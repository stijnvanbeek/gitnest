#!/bin/sh
# Dev launcher. --no-sandbox disables Chromium's sandbox, which some systems
# need for Electron to start at all; drop it if your setup allows the sandbox.
npx electron . --no-sandbox