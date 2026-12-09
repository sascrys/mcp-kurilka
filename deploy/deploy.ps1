# Деплой/обновление курилки на сервер по SSH (нужен вход по ключу).
#   powershell -ExecutionPolicy Bypass -File deploy\deploy.ps1 -Server root@1.2.3.4
#   (или задай переменную окружения KURILKA_SERVER)
# Данные (/var/lib/kurilka) и секреты (/etc/kurilka.env) на сервере при обновлении сохраняются.
param([string]$Server = $env:KURILKA_SERVER)
if (-not $Server) { throw 'Укажи сервер: -Server root@1.2.3.4 (или $env:KURILKA_SERVER)' }
$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$tgz = Join-Path $env:TEMP 'kurilka-mcp.tgz'
if (Test-Path $tgz) { Remove-Item $tgz }

tar -czf $tgz -C $root --exclude=.git --exclude=node_modules --exclude=data --exclude=*.log --exclude=runner.config.json .
if ($LASTEXITCODE -ne 0) { throw 'tar упал' }

scp -q -o BatchMode=yes $tgz (Join-Path $PSScriptRoot 'remote-setup.sh') "${Server}:/tmp/"
if ($LASTEXITCODE -ne 0) { throw 'scp упал' }

ssh -o BatchMode=yes $Server "tr -d '\r' < /tmp/remote-setup.sh > /tmp/kurilka-setup.sh && bash /tmp/kurilka-setup.sh /tmp/kurilka-mcp.tgz; rc=`$?; rm -f /tmp/remote-setup.sh /tmp/kurilka-setup.sh; exit `$rc"
if ($LASTEXITCODE -ne 0) { throw 'установка на сервере упала' }
Remove-Item $tgz
Write-Host "Готово: http://$($Server.Split('@')[-1]):3737/"
