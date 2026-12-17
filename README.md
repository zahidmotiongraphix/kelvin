# Kelvin

Time tracking for the Motion Graphix team.

- `app/` is the Windows tracker (Electron). Employees install it once and it updates itself.
- `Kelvin-Dashboard.html` is the admin dashboard. Open it in Chrome.
- `supabase_setup.sql` is the database setup for the Supabase project.

## Releasing an update

1. Change the code and raise `version` in `app/package.json`.
2. Push to `main`. The build starts when `app/package.json` changes.
3. GitHub builds the installer and uploads it to Supabase storage. Every installed app updates within a few hours.

The repository needs one secret, `SUPABASE_SERVICE_KEY`, under Settings > Secrets and variables > Actions.
