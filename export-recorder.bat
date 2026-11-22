@echo off
cd /d "%~dp0"
echo Exporting the Recorder data to one file. This can take a few minutes...
node export-recorder.js
pause
