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

# Unblock file and clear ReadOnly attribute to bypass Windows Protected View prompts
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

$hadWord = @(Get-Process -Name WINWORD -ErrorAction SilentlyContinue).Count -gt 0
$word = $null
$doc = $null
$prevDisplayAlerts = $null
$prevAutomationSecurity = $null
$prevActivePrinter = $null

try {
    try {
        $word = New-Object -ComObject Word.Application
    } catch {
        Write-Host "NO_WORD_COM"
        Write-Error "Microsoft Word COM is not available on this host."
        exit 2
    }

    try { $word.Visible = $false } catch {}
    try { $prevDisplayAlerts = $word.DisplayAlerts; $word.DisplayAlerts = 0 } catch {} # wdAlertsNone = 0
    try { $prevAutomationSecurity = $word.AutomationSecurity; $word.AutomationSecurity = 3 } catch {} # msoAutomationSecurityForceDisable = 3
    try { $word.Options.ConfirmConversions = $false } catch {}
    try { $word.Options.SaveNormalPrompt = $false } catch {}
    try { $word.Options.PrintBackground = $false } catch {}
    try { $word.Options.WarnBeforeSavingPrintingSendingMarkup = $false } catch {}

    # Crucial on Windows: ensure ActivePrinter is set to a valid virtual printer (e.g. Microsoft Print to PDF)
    # so Word never stalls probing missing default printers when paginating for PDF export.
    try {
        $prevActivePrinter = $word.ActivePrinter
        $pdfPrinter = Get-Printer -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "*Microsoft Print to PDF*" } | Select-Object -First 1
        if ($pdfPrinter) {
            $word.ActivePrinter = $pdfPrinter.Name
        }
    } catch {}

    # Open document read-only without changing anything in the original file
    $doc = Invoke-WithComRetry {
        try {
            return $word.Documents.OpenNoRepairDialog($resolvedIn, $false, $true, $false, "", "", $false, "", "", 0, 0, $false, $false, 0, $true)
        } catch {
            try {
                return $word.Documents.Open($resolvedIn, $false, $true, $false)
            } catch {
                $pv = $word.ProtectedViewWindows.Open($resolvedIn)
                return $pv.Edit()
            }
        }
    }

    if (-not $doc) {
        throw "Could not open document in Microsoft Word."
    }

    # Disable track-changes markup balloons unless originally printed, export exact document layout to PDF
    try {
        Invoke-WithComRetry {
            # wdExportFormatPDF = 17, OpenAfterExport = $false, OptimizeFor = 0 (wdExportOptimizeForPrint)
            $doc.ExportAsFixedFormat($resolvedOut, 17, $false, 0)
        }
    } catch {
        Invoke-WithComRetry {
            $doc.SaveAs2($resolvedOut, 17)
        }
    }

    if (-not (Test-Path $resolvedOut) -or (Get-Item $resolvedOut).Length -lt 500) {
        throw "Microsoft Word did not produce a valid PDF output file."
    }

    Write-Host "SUCCESS: $resolvedOut"
    exit 0
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
finally {
    if ($doc) {
        try { $doc.Close(0) } catch {} # wdDoNotSaveChanges = 0
    }
    if ($word) {
        if ($hadWord) {
            if ($null -ne $prevDisplayAlerts) { try { $word.DisplayAlerts = $prevDisplayAlerts } catch {} }
            if ($null -ne $prevAutomationSecurity) { try { $word.AutomationSecurity = $prevAutomationSecurity } catch {} }
            if ($null -ne $prevActivePrinter) { try { $word.ActivePrinter = $prevActivePrinter } catch {} }
        } else {
            try {
                if ($word.Documents.Count -eq 0) {
                    $word.Quit(0)
                }
            } catch {}
        }
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
