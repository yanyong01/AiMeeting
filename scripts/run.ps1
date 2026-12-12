param([ValidateSet('dev','build','test','dist','start','typecheck')][string]$Task = 'dev')
$ErrorActionPreference = 'Stop'
$nodeExecutable = (Get-Command node).Source
$nodeMajor = [int]((& $nodeExecutable -p 'process.versions.node.split(".")[0]') | Select-Object -Last 1)
if ($nodeMajor -lt 24) {
  $bundledNode = Join-Path $env:USERPROFILE '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
  if (Test-Path -LiteralPath $bundledNode) { $nodeExecutable = $bundledNode } else { throw '请安装 Node.js 24 LTS，或使用已打包的桌面应用。' }
}
$env:Path = (Split-Path $nodeExecutable) + ';' + $env:Path
$npmCli = Join-Path (Split-Path (Get-Command npm.cmd).Source) 'node_modules/npm/bin/npm-cli.js'
Set-Location (Split-Path $PSScriptRoot)
& $nodeExecutable $npmCli run $Task
exit $LASTEXITCODE
