#!/bin/bash
set -e

echo "Initializing Posit Workbench container with customized settings..."

echo "Configuring Positron settings..."

# Create the settings file with workspace trusting disabled and other settings
cat > /etc/rstudio/positron-user-settings.json << EOF
{
  "security.workspace.trust.enabled": false,
  "security.workspace.trust.banner": "never",
  "security.workspace.trust.startupPrompt": "never",
  "extensions.autoUpdate": false,
  "extensions.autoCheckUpdates": false,
  "update.showReleaseNotes": false,
  "update.mode": "none",
  "telemetry.telemetryLevel": "off"
}
EOF

echo "Global Positron settings configured successfully."

# Give the test user ownership of the workspace. Use the UID because startup.sh,
# which runs later, creates the user. 10000 is the image's default UID.
TESTUSER_UID="${PWB_TESTUSER_UID:-10000}"
echo "Setting ownership of content-workspace to the test user (UID $TESTUSER_UID)"
chown -R "$TESTUSER_UID:$TESTUSER_UID" /content-workspace

# Start Posit Workbench using supervisord (the default command for the image)
echo "Starting Posit Workbench..."
exec /usr/bin/supervisord -c /etc/supervisor/supervisord.conf
