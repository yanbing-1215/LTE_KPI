# Runs ONE ODBC query and writes a JSON response file.
#
# Invoked by the Host half as:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass
#       -File odbc-query.ps1 -RequestPath <request.json> -ResponsePath <response.json>
#
# The request/response are files (not stdout) so that long result sets, Chinese
# cell values and driver messages survive the Windows codepage boundary intact.
#
# Killing this process tears down the ODBC connection, so the database session
# is really cancelled server-side — that is how the 停止 button works.
#
# Request : { dsn, user, password, sql, maxRows, timeoutSec }
# Response: { ok:true, columns:[{name,type}], rows:[[...]], rowCount, truncated,
#             elapsedMs, serverVersion, database }
#         | { ok:false, error }

param(
    [Parameter(Mandatory = $true)][string]$RequestPath,
    [Parameter(Mandatory = $true)][string]$ResponsePath
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$invariant = [System.Globalization.CultureInfo]::InvariantCulture

[System.Threading.Thread]::CurrentThread.CurrentCulture = $invariant
[System.Threading.Thread]::CurrentThread.CurrentUICulture = $invariant

$connection = $null
$reader = $null
$stopwatch = $null

function Write-Response {
    param([hashtable]$Object)
    try {
        $json = $Object | ConvertTo-Json -Depth 8 -Compress
        [System.IO.File]::WriteAllText($ResponsePath, $json, $utf8)
    } catch {
        [System.IO.File]::WriteAllText($ResponsePath, '{"ok":false,"error":"failed to serialize query result"}', $utf8)
    }
}

function Convert-Cell {
    param([object]$Value)
    if ($null -eq $Value -or $Value -is [System.DBNull]) { return $null }
    if ($Value -is [datetime]) { return $Value.ToString('yyyy-MM-dd HH:mm:ss', $invariant) }
    if ($Value -is [System.DateTimeOffset]) { return $Value.ToString('yyyy-MM-dd HH:mm:ss', $invariant) }
    if ($Value -is [byte[]]) { return ('[binary ' + $Value.Length + ' bytes]') }
    if ($Value -is [bool]) { return [bool]$Value }
    # Numbers MUST stay numbers: the Host does arithmetic on them (expression
    # evaluation, thresholds, sorting, totals) and a quoted "123" silently turns
    # every ratio into null. ConvertTo-Json emits them unquoted, and the driver
    # reports all IQ numeric columns as Decimal/int, which both round-trip.
    if ($Value -is [decimal]) { return [decimal]$Value }
    # Byte/SByte/SByte come back from IQ for TINYINT columns (HOUR_ID, MIN_ID),
    # and UInt16..UInt64 for other narrow integer types.
    if ($Value -is [byte] -or $Value -is [sbyte] -or $Value -is [int16] -or $Value -is [uint16] -or
        $Value -is [int] -or $Value -is [uint32] -or $Value -is [long] -or $Value -is [uint64] -or
        $Value -is [int64]) { return $Value }
    if ($Value -is [double] -or $Value -is [single]) {
        $num = [double]$Value
        # NaN/Infinity would make ConvertTo-Json throw; the Host treats them as null.
        if ([double]::IsNaN($num) -or [double]::IsInfinity($num)) { return $null }
        return $num
    }
    try { return [System.Convert]::ToString($Value, $invariant) } catch { return [string]$Value }
}

try {
    $request = [System.IO.File]::ReadAllText($RequestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

    $dsn = [string]$request.dsn
    if ([string]::IsNullOrWhiteSpace($dsn)) { throw 'missing DSN in request' }

    $timeoutSec = 300
    if ($null -ne $request.timeoutSec) {
        $parsedTimeout = 0
        if ([int]::TryParse([string]$request.timeoutSec, [ref]$parsedTimeout) -and $parsedTimeout -gt 0) {
            $timeoutSec = $parsedTimeout
        }
    }

    $maxRows = 0
    if ($null -ne $request.maxRows) {
        $parsedRows = 0
        if ([int]::TryParse([string]$request.maxRows, [ref]$parsedRows) -and $parsedRows -gt 0) {
            $maxRows = $parsedRows
        }
    }

    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

    $connection = New-Object System.Data.Odbc.OdbcConnection
    # NOTE: this driver manager does NOT accept the {braced} form for DSN
    # (`DSN={LTE_ENM}` fails with IM002) — plain key=value only. The Host half
    # therefore rejects DSN/user/password values containing ; { } " or newlines.
    $parts = New-Object System.Collections.ArrayList
    [void]$parts.Add('DSN=' + $dsn)
    $requestUser = [string]$request.user
    $requestPassword = [string]$request.password
    if (-not [string]::IsNullOrWhiteSpace($requestUser)) { [void]$parts.Add('UID=' + $requestUser) }
    if (-not [string]::IsNullOrWhiteSpace($requestPassword)) { [void]$parts.Add('PWD=' + $requestPassword) }
    $connection.ConnectionString = ($parts -join ';')
    $connection.Open()

    $command = $connection.CreateCommand()
    $command.CommandText = [string]$request.sql
    $command.CommandTimeout = $timeoutSec

    $reader = $command.ExecuteReader()
    $fieldCount = $reader.FieldCount

    $columns = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $fieldCount; $i++) {
        $typeName = 'string'
        try { $typeName = [string]$reader.GetFieldType($i).Name } catch { }
        [void]$columns.Add(@{ name = [string]$reader.GetName($i); type = $typeName })
    }

    $rows = New-Object System.Collections.ArrayList
    $truncated = $false
    if ($fieldCount -gt 0) {
        while ($true) {
            if ($maxRows -gt 0 -and $rows.Count -ge $maxRows) {
                # One extra probe tells us whether more rows exist.
                if ($reader.Read()) { $truncated = $true }
                break
            }
            if (-not $reader.Read()) { break }
            $row = [object[]]::new($fieldCount)
            for ($i = 0; $i -lt $fieldCount; $i++) {
                $row[$i] = Convert-Cell $reader.GetValue($i)
            }
            [void]$rows.Add($row)
        }
    }

    $serverVersion = ''
    $database = ''
    try { $serverVersion = [string]$connection.ServerVersion } catch { }
    try { $database = [string]$connection.Database } catch { }

    $stopwatch.Stop()

    Write-Response @{
        ok            = $true
        columns       = @($columns)
        rows          = @($rows)
        rowCount      = $rows.Count
        truncated     = $truncated
        elapsedMs     = [int]$stopwatch.ElapsedMilliseconds
        serverVersion = $serverVersion
        database      = $database
    }
} catch {
    $message = [string]$_.Exception.Message
    $inner = $_.Exception.InnerException
    while ($null -ne $inner) {
        $message = $message + ' ' + [string]$inner.Message
        $inner = $inner.InnerException
    }
    Write-Response @{ ok = $false; error = $message }
} finally {
    if ($null -ne $reader) {
        try { $reader.Close() } catch { }
    }
    if ($null -ne $connection) {
        try { $connection.Close() } catch { }
    }
}
