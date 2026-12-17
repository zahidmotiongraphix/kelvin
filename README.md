# Kelvin

Time tracking for the Motion Graphix team.

- `app/` is the Windows tracker (Electron). Employees install it once and it updates itself.
- `Kelvin-Dashboard.html` is the admin dashboard. Open it in Chrome.
- `supabase_setup.sql` is the database setup for the Supabase project.

## Releasing an update

1. Change the code and raise `version` in `app/package.json`.
2. Push to `main`. The build starts when `app/package.json` changes.
3. GitHub builds the installer and publishes it as a release. Every installed app updates within a few hours.

Download the latest installer: https://github.com/zahidmotiongraphix/kelvin/releases/latest/download/Kelvin-Setup.exe
