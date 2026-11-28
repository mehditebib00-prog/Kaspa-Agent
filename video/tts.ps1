# Generates one WAV per scene with the built-in Windows voice (Microsoft Zira, en-US).
Add-Type -AssemblyName System.Speech
$scenes = Get-Content -Raw -Path "$PSScriptRoot\script.json" | ConvertFrom-Json
foreach ($s in $scenes) {
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $synth.SelectVoice("Microsoft Zira Desktop")
  $synth.Rate = 1
  $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(44100, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $synth.SetOutputToWaveFile("$PSScriptRoot\audio\$($s.id).wav", $fmt)
  $synth.Speak($s.text)
  $synth.Dispose()
}
