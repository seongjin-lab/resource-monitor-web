using System.Diagnostics;
using System.Text;
using ResourceMonitor.Web.Data;

namespace ResourceMonitor.Web.Monitoring;

/// <summary>
/// 공통 타이머로 켜져 있는 서버의 수집 루프를 깨운다. 서버 목록이 바뀌면 RequestReconcile()로 루프를 다시 맞춘다.
/// 브라우저가 열려 있지 않아도 항상 수집해 DB에 기록한다.
/// </summary>
public sealed class MonitorService(
    ServerStore servers,
    SettingsStore settings,
    SampleStore samples,
    SampleWriter writer,
    LiveState live,
    EventBroker broker,
    ILogger<MonitorService> logger) : BackgroundService
{
    private const int ConnectionFailureLimit = 5;
    private readonly Dictionary<Guid, Worker> workers = new();
    private readonly SemaphoreSlim signal = new(0);
    private TaskCompletionSource<AppSettings> collectionTick = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private DateTime lastPurge = DateTime.MinValue;

    public void RequestReconcile() => signal.Release();

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        Task clock = RunClockAsync(stoppingToken);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                Reconcile(stoppingToken);
                PurgeIfDue();
            }
            catch (Exception error)
            {
                logger.LogError(error, "수집 대상 서버를 정리하지 못했습니다.");
            }

            try
            {
                await signal.WaitAsync(TimeSpan.FromMinutes(1), stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }

        foreach (var worker in workers.Values)
        {
            worker.Cancellation.Cancel();
        }

        await Task.WhenAll(workers.Values.Select(worker => worker.Task));
        await clock;
    }

    private async Task RunClockAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(settings.Current.IntervalSeconds));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                var current = settings.Current;
                var period = TimeSpan.FromSeconds(current.IntervalSeconds);
                if (timer.Period != period)
                {
                    timer.Period = period;
                }

                // 다음 회차를 먼저 준비해 조회 중이던 서버에 지난 회차가 쌓이지 않도록 한다.
                var next = new TaskCompletionSource<AppSettings>(TaskCreationOptions.RunContinuationsAsynchronously);
                Interlocked.Exchange(ref collectionTick, next).SetResult(current);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }

    private void Reconcile(CancellationToken stoppingToken)
    {
        var current = servers.List().ToDictionary(server => server.Id);
        foreach (var (id, worker) in workers.ToArray())
        {
            if (!current.TryGetValue(id, out var server) || !server.Enabled || !SameConnection(server, worker.Server))
            {
                worker.Cancellation.Cancel();
                workers.Remove(id);
                if (!current.ContainsKey(id))
                {
                    live.Remove(id);
                }
            }
            else if (worker.Task.IsCompletedSuccessfully && worker.Task.Result is { } reason)
            {
                if (servers.TryDisable(server))
                {
                    current[id] = server with { Enabled = false };
                    live.SetState(id, LiveStates.Disabled, reason);
                    broker.Publish("servers", new { });
                    logger.LogWarning("{Server} 서버의 수집을 자동으로 껐습니다. {Reason}", server.Name, reason);
                }
                else
                {
                    current.Remove(id);
                    RequestReconcile();
                }

                workers.Remove(id);
            }
        }

        foreach (var server in current.Values)
        {
            if (!server.Enabled)
            {
                if (live.Get(server.Id).State != LiveStates.Disabled)
                {
                    live.SetState(server.Id, LiveStates.Disabled);
                }

                continue;
            }

            if (!workers.ContainsKey(server.Id))
            {
                var cancellation = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
                var task = Task.Run(() => RunAsync(server, cancellation.Token));
                workers[server.Id] = new Worker(server, cancellation, task);
                _ = task.ContinueWith(completed =>
                {
                    if (completed.Result is not null)
                    {
                        RequestReconcile();
                    }
                }, CancellationToken.None, TaskContinuationOptions.OnlyOnRanToCompletion, TaskScheduler.Default);
            }
        }
    }

    private async Task<string?> RunAsync(ServerRecord server, CancellationToken cancellationToken)
    {
        live.SetState(server.Id, LiveStates.Connecting);
        SshTarget target;
        try
        {
            target = ToTarget(server);
        }
        catch (Exception error)
        {
            logger.LogWarning(error, "{Server} 인증 정보를 복호화하지 못했습니다.", server.Name);
            live.SetState(server.Id, LiveStates.Error, "저장된 인증 정보를 열 수 없습니다. 서버 설정에서 비밀번호나 키를 다시 입력하세요.");
            return null;
        }

        using var collector = new SshCollector(target);
        Task<RootDirectoryUsage>? directoryScan = null;
        RootDirectoryUsage? rootDirectories = null;
        long lastDirectoryScan = 0;
        int failures = 0;
        int connectionFailures = 0;
        long retryAt = 0;
        string? disableReason = null;
        while (!cancellationToken.IsCancellationRequested)
        {
            int interval = 0;
            try
            {
                var current = await Volatile.Read(ref collectionTick).Task.WaitAsync(cancellationToken);
                if (Environment.TickCount64 < retryAt)
                {
                    continue;
                }

                interval = current.IntervalSeconds;
                var (values, specs) = await collector.ReadAsync(cancellationToken, Math.Max(15, interval * 3));
                failures = 0;
                connectionFailures = 0;
                // 접속 직후 첫 조회는 다음 공통 회차에서 CPU 변화량을 계산할 때 사용한다.
                if (values.Cpu is { } cpu)
                {
                    var sample = new Sample(server.Id, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), interval * 1000,
                        values.Cpu, values.Memory, values.Disk, values.Io);
                    var warnings = current.ServerWarnings.GetValueOrDefault(server.Id) is { Enabled: true } activeWarnings
                        ? activeWarnings
                        : null;
                    bool cpuWarn = Math.Round(cpu, 2) >= (warnings?.CpuWarn ?? current.CpuWarn);
                    bool memoryWarn = values.Memory is { } memory && Math.Round(memory, 2) >= (warnings?.MemoryWarn ?? current.MemoryWarn);
                    var topProcesses = cpuWarn || memoryWarn
                        ? await collector.ReadTopProcessesAsync(cpuWarn, memoryWarn, cancellationToken)
                        : null;
                    cancellationToken.ThrowIfCancellationRequested();
                    bool diskWarn = values.Disk is { } disk && disk >= (warnings?.DiskWarn ?? current.DiskWarn);
                    if (diskWarn)
                    {
                        if (directoryScan?.IsCompleted == true)
                        {
                            rootDirectories = await directoryScan;
                            directoryScan = null;
                        }

                        if (directoryScan is null && (lastDirectoryScan == 0 ||
                            Stopwatch.GetElapsedTime(lastDirectoryScan) >= TimeSpan.FromMinutes(5)))
                        {
                            lastDirectoryScan = Stopwatch.GetTimestamp();
                            directoryScan = SshCollector.ReadRootDirectoriesAsync(target, cancellationToken);
                        }
                    }

                    writer.Enqueue(sample);
                    live.OnSample(sample, specs, topProcesses, diskWarn ? rootDirectories : null);
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception error)
            {
                failures++;
                connectionFailures = error is SshConnectFailureException ? connectionFailures + 1 : 0;
                string message = SshCollector.DescribeError(error);
                if (connectionFailures >= ConnectionFailureLimit)
                {
                    disableReason = $"SSH 접속이 {ConnectionFailureLimit}회 연속 실패해 수집을 자동으로 껐습니다. {message}";
                    break;
                }

                live.SetState(server.Id, LiveStates.Error, message);
                retryAt = Environment.TickCount64 + Math.Min(60_000L, interval * 1000L * (1 << Math.Min(failures, 6)));
            }
        }

        if (directoryScan is not null)
        {
            await directoryScan;
        }

        return disableReason;
    }

    public SshTarget ToTarget(ServerRecord server)
    {
        string secret = Encoding.UTF8.GetString(servers.Unprotect(server.Secret));
        byte[]? key = server.PrivateKey is { } protectedKey ? servers.Unprotect(protectedKey) : null;
        return new SshTarget(server.Host, server.Port, server.User, server.Fingerprint, secret, key);
    }

    private void PurgeIfDue()
    {
        if (DateTime.UtcNow - lastPurge < TimeSpan.FromHours(1))
        {
            return;
        }

        lastPurge = DateTime.UtcNow;
        long before = DateTimeOffset.UtcNow.AddDays(-settings.Current.RetentionDays).ToUnixTimeMilliseconds();
        long deleted = samples.Purge(before);
        if (deleted > 0)
        {
            logger.LogInformation("보관 기간이 지난 지표 {Count}건을 지웠습니다.", deleted);
        }
    }

    private static bool SameConnection(ServerRecord a, ServerRecord b) =>
        a.Host == b.Host && a.Port == b.Port && a.User == b.User && a.Fingerprint == b.Fingerprint &&
        a.AuthType == b.AuthType && a.Secret.AsSpan().SequenceEqual(b.Secret) &&
        (a.PrivateKey ?? []).AsSpan().SequenceEqual(b.PrivateKey ?? []);

    private sealed record Worker(ServerRecord Server, CancellationTokenSource Cancellation, Task<string?> Task);
}
