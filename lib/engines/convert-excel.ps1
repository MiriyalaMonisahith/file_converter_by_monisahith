param (
    [Parameter(Mandatory=$true)]
    [string]$InputPath,
    [Parameter(Mandatory=$true)]
    [string]$OutputPath
)

$ErrorActionPreference = 'Stop'

$resolvedIn = [System.IO.Path]::GetFullPath($InputPath)
$resolvedOut = [System.IO.Path]::GetFullPath($OutputPath)

if (-not (Test-Path $resolvedIn)) {
    Write-Error "Input file not found: $resolvedIn"
    exit 1
}

Unblock-File -Path $resolvedIn -ErrorAction SilentlyContinue
try {
    [System.IO.File]::SetAttributes($resolvedIn, [System.IO.FileAttributes]::Normal)
} catch {}

if (Test-Path $resolvedOut) {
    Remove-Item -Path $resolvedOut -Force -ErrorAction SilentlyContinue
}

function Invoke-WithComRetry {
    param(
        [scriptblock]$Action,
        [int]$MaxAttempts = 5
    )
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            return & $Action
        } catch {
            $msg = $_.Exception.Message
            $hresult = $_.Exception.HResult
            $isBusy = ($hresult -eq -2147418111) -or ($hresult -eq -2147417846) -or ($msg -match "RPC_E_CALL_REJECTED|busy|0x80010001|0x8001010A")
            if ($isBusy -and $attempt -lt $MaxAttempts) {
                Start-Sleep -Milliseconds (350 * $attempt)
                continue
            }
            throw
        }
    }
}

$hadExcel = @(Get-Process -Name EXCEL -ErrorAction SilentlyContinue).Count -gt 0
$excel = $null
$wb = $null
$prevDisplayAlerts = $null
$prevAutomationSecurity = $null

try {
    try {
        $excel = New-Object -ComObject Excel.Application
    } catch {
        Write-Host "NO_EXCEL_COM"
        Write-Error "Microsoft Excel COM is not available on this host."
        exit 2
    }

    try { $excel.Visible = $false } catch {}
    try { $excel.ScreenUpdating = $false } catch {}
    try { $excel.EnableEvents = $false } catch {}
    try { $prevDisplayAlerts = $excel.DisplayAlerts; $excel.DisplayAlerts = $false } catch {}
    try { $prevAutomationSecurity = $excel.AutomationSecurity; $excel.AutomationSecurity = 3 } catch {}

    $wb = Invoke-WithComRetry {
        try {
            # UpdateLinks = 0, ReadOnly = $true, IgnoreReadOnlyRecommended = $true
            return $excel.Workbooks.Open($resolvedIn, 0, $true, [Type]::Missing, [Type]::Missing, [Type]::Missing, $true)
        } catch {
            $pv = $excel.ProtectedViewWindows.Open($resolvedIn)
            return $pv.Edit()
        }
    }

    if (-not $wb) {
        throw "Could not open workbook in Microsoft Excel."
    }

    Invoke-WithComRetry {
        # xlTypePDF = 0, Quality = 0 (xlQualityStandard)
        $wb.ExportAsFixedFormat(0, $resolvedOut)
    }

    if (-not (Test-Path $resolvedOut) -or (Get-Item $resolvedOut).Length -lt 500) {
        throw "Microsoft Excel did not produce a valid PDF output file."
    }

    Write-Host "SUCCESS: $resolvedOut"
    exit 0
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
finally {
    if ($wb) {
        try { $wb.Close($false) } catch {}
    }
    if ($excel) {
        if ($hadExcel) {
            if ($null -ne $prevDisplayAlerts) { try { $excel.DisplayAlerts = $prevDisplayAlerts } catch {} }
            if ($null -ne $prevAutomationSecurity) { try { $excel.AutomationSecurity = $prevAutomationSecurity } catch {} }
            try { $excel.ScreenUpdating = $true } catch {}
            try { $excel.EnableEvents = $true } catch {}
        } else {
            try {
                if ($excel.Workbooks.Count -eq 0) {
                    $excel.Quit()
                }
            } catch {}
        }
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
