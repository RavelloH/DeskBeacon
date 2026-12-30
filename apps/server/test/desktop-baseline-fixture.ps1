param(
    [Parameter(Mandatory)]
    [string] $ScratchDirectory
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

$statePath = Join-Path $ScratchDirectory 'desktop-state.json'
$fixtureFile = Join-Path $ScratchDirectory 'desktop-fixture.txt'
[IO.File]::WriteAllText($fixtureFile, 'DeskBeacon file dialog fixture')

$window = New-Object Windows.Forms.Form
$window.Text = 'DeskBeacon QA ' + [Guid]::NewGuid().ToString('N')
$window.Size = New-Object Drawing.Size(540, 340)
$window.StartPosition = 'CenterScreen'

$secondary = New-Object Windows.Forms.Form
$secondary.Text = $window.Text + ' secondary'
$secondary.Size = New-Object Drawing.Size(330, 180)
$secondary.StartPosition = 'Manual'
$secondary.Location = New-Object Drawing.Point(60, 60)
$secondaryAccessibleName = 'Fixture secondary input'
$secondaryInput = New-Object Windows.Forms.TextBox
$secondaryInput.AccessibleName = $secondaryAccessibleName
$secondaryInput.Text = 'secondary sentinel'
$secondaryInput.SetBounds(12, 20, 270, 28)
$secondary.Controls.Add($secondaryInput)

$editor = New-Object Windows.Forms.TextBox
$editor.AccessibleName = 'Fixture editor'
$editor.Multiline = $true
$editor.SetBounds(12, 12, 490, 130)
$editor.Text = 'initial fixture text'

$choice = New-Object Windows.Forms.CheckBox
$choice.Text = 'Fixture choice'
$choice.SetBounds(12, 160, 190, 30)

$fileButton = New-Object Windows.Forms.Button
$fileButton.Text = 'Open fixture file'
$fileButton.SetBounds(12, 200, 180, 32)
$dialog = New-Object Windows.Forms.OpenFileDialog
$dialog.Title = $window.Text + ' file dialog'
$dialog.InitialDirectory = $ScratchDirectory
$dialog.FileName = 'desktop-fixture.txt'

$script:dialogOpened = $false
$script:selectedFixture = $false
function Save-FixtureState {
    $state = [ordered]@{
        pid = $PID
        title = $window.Text
        windowId = 'w-' + $window.Handle.ToInt64()
        secondaryWindowId = 'w-' + $secondary.Handle.ToInt64()
        secondaryTitle = $secondary.Text
        editor = $editor.Text
        secondaryEditor = $secondaryInput.Text
        checked = $choice.Checked
        dialogOpened = $script:dialogOpened
        selectedFixture = $script:selectedFixture
        ownsForeground = $window.ContainsFocus
        screens = [Windows.Forms.Screen]::AllScreens.Count
    }
    $json = $state | ConvertTo-Json -Compress
    $tempState = $statePath + '.tmp'
    [IO.File]::WriteAllText($tempState, $json)
    if ([IO.File]::Exists($statePath)) {
        $backupState = $statePath + '.bak'
        [IO.File]::Replace($tempState, $statePath, $backupState)
        [IO.File]::Delete($backupState)
    } else {
        [IO.File]::Move($tempState, $statePath)
    }
}
$editor.add_TextChanged({ Save-FixtureState })
$secondaryInput.add_TextChanged({ Save-FixtureState })
$choice.add_CheckedChanged({ Save-FixtureState })
$fileButton.add_Click({
    $script:dialogOpened = $true
    Save-FixtureState
    $script:selectedFixture = $dialog.ShowDialog($window) -eq 'OK' -and $dialog.FileName -eq $fixtureFile
    Save-FixtureState
})
$window.Controls.AddRange(@($editor, $choice, $fileButton))
$window.add_Shown({
    $secondary.Show($window)
    $window.Activate()
    Save-FixtureState
})
$window.add_Activated({ if ($secondary.IsHandleCreated) { Save-FixtureState } })
$window.add_Deactivate({ if ($secondary.IsHandleCreated) { Save-FixtureState } })
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 120000
$timer.add_Tick({ $window.Close() })
try {
    $timer.Start()
    [Windows.Forms.Application]::Run($window)
} finally {
    $timer.Dispose()
    $dialog.Dispose()
    $secondary.Dispose()
    $window.Dispose()
}
