import { sshEndpoint } from "./project.js";

export async function forwardFresh(exec, appHome, host, remotePort, expectedUrl = null) {
  const { destination, options } = sshEndpoint(host);
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new Error("Invalid Fresh remote port.");
  const portOption = options.map((part) => `, '${part}'`).join("");
  const home = appHome.replaceAll("'", "''");
  const expectedPort = Number(/^http:\/\/127.0.0.1:(\d+)\/$/.exec(expectedUrl)?.[1] ?? 0);
  // The SSH target comes from the selected Herdr machine, and both ports
  // are integers. SSH uses the existing OpenSSH config and checking policy.
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$identity = '${home}|${host}|${remotePort}'
$hasher = [Security.Cryptography.SHA256]::Create()
$key = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity))).Replace('-', '')
$hasher.Dispose()
$mutex = [Threading.Mutex]::new($false, "Local\\HerdrFresh-$key")
try { $locked = $mutex.WaitOne(15000) } catch [Threading.AbandonedMutexException] { $locked = $true }
if (!$locked) { $mutex.Dispose(); throw 'Another Fresh connection is opening this tunnel.' }
function Test-Forward($port, $owner) {
  $bound = netstat.exe -ano -p tcp | Select-String "^\\s*TCP\\s+127\\.0\\.0\\.1:$port\\s+0\\.0\\.0\\.0:0\\s+\\S+\\s+$owner\\s*$"
  return $null -ne $bound
}
function Test-FreshPage($port) {
  $client = [Net.Sockets.TcpClient]::new()
  try {
    if (!$client.ConnectAsync([Net.IPAddress]::Loopback, [int]$port).Wait(1500)) { return $false }
    $stream = $client.GetStream()
    $stream.ReadTimeout = 1500
    $stream.WriteTimeout = 1500
    $request = [Text.Encoding]::ASCII.GetBytes("GET / HTTP/1.1\`r\`nHost: 127.0.0.1:$port\`r\`nConnection: close\`r\`n\`r\`n")
    $stream.Write($request, 0, $request.Length)
    $prefix = New-Object byte[] 13
    $count = 0
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($count -lt $prefix.Length) {
      $remaining = 4000 - [int]$clock.ElapsedMilliseconds
      if ($remaining -le 0) { return $false }
      $read = $stream.ReadAsync($prefix, $count, $prefix.Length - $count)
      if (!$read.Wait($remaining) -or $read.Result -eq 0) { return $false }
      $count += $read.Result
    }
    return [Text.Encoding]::ASCII.GetString($prefix) -match '^HTTP/1[.][01] 200 $'
  } catch { return $false } finally { $client.Dispose() }
}
try {
$directory = Join-Path '${home}' 'fresh-tunnels'
[IO.Directory]::CreateDirectory($directory) | Out-Null
$primary = Join-Path $directory "$key.json"
$expected = ${expectedPort || 0}
$record = if ($expected) { Join-Path $directory "$key-$expected.json" } else { $primary }
$previous = if (Test-Path -LiteralPath $record) { $record } else { $primary }
$saved = $null
if (Test-Path -LiteralPath $previous) {
  try {
    $saved = Get-Content -LiteralPath $previous -Raw | ConvertFrom-Json
  } catch { }
  if ($saved) {
    $running = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
    if ((!$expected -or $saved.port -eq $expected) -and $running.ProcessName -eq 'ssh' -and $running.StartTime.ToFileTimeUtc().ToString() -eq $saved.started -and (Test-Forward $saved.port $running.Id)) {
      $deadline = [DateTime]::UtcNow.AddSeconds(8)
      do {
        if (Test-FreshPage $saved.port) {
          $specific = Join-Path $directory "$key-$($saved.port).json"
          if (!(Test-Path -LiteralPath $specific)) {
            $saved | ConvertTo-Json -Compress | Set-Content -LiteralPath $specific -Encoding utf8
          }
          Write-Output $saved.port
          exit 0
        }
        Start-Sleep -Milliseconds 250
      } while ([DateTime]::UtcNow -lt $deadline)
      throw 'The existing Fresh tunnel is listening but the remote page is unavailable.'
    }
  }
}
$preferred = $expected
if (!$preferred -and $saved -and $saved.port) { $preferred = [int]$saved.port }
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $preferred)
try { $listener.Start() } catch {
  if ($expected -or !$preferred) { throw }
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
}
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$forward = "127.0.0.1:\${port}:127.0.0.1:${remotePort}"
$ssh = Get-Command ssh.exe -CommandType Application
$child = Start-Process -FilePath $ssh.Source -ArgumentList @('-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-L', $forward${portOption}, '--', '${destination}') -WindowStyle Hidden -PassThru
try {
  $deadline = [DateTime]::UtcNow.AddSeconds(12)
  do {
    if ($child.HasExited) { throw 'SSH exited before it established the Fresh tunnel.' }
    if ((Test-Forward $port $child.Id) -and (Test-FreshPage $port)) {
      $ownership = @{pid=$child.Id; port=$port; started=$child.StartTime.ToFileTimeUtc().ToString()} | ConvertTo-Json -Compress
      $ownership | Set-Content -LiteralPath (Join-Path $directory "$key-$port.json") -Encoding utf8
      $ownership | Set-Content -LiteralPath $primary -Encoding utf8
      Write-Output $port
      exit 0
    }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)
  throw 'Timed out waiting for the Fresh SSH tunnel.'
} catch {
  if (!$child.HasExited) { $child.Kill() }
  throw
}
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}`;
  const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 40000 });
  const port = Number(result.stdout.trim());
  if (result.code !== 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Could not forward Fresh from ${host}: ${result.stderr.trim() || "no local port reported"}`);
  }
  return `http://127.0.0.1:${port}/`;
}
