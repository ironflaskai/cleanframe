$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$pythonCandidates = @(
  (Get-Command python -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
  (Get-Command py -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
  'C:\Users\Shadow\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe'
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
if (-not $pythonCandidates) {
  throw 'Python 3.10 or newer is required to run CleanFrame.'
}
$pythonExe = $pythonCandidates[0]
Set-Location -LiteralPath $projectRoot
if ((Split-Path -Leaf $pythonExe) -eq 'py.exe') {
  & $pythonExe -3 server.py
} else {
  & $pythonExe server.py
}
