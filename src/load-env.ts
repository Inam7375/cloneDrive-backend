// Imported first by the entry points (server, staff script), never by tests: they set their own settings.
// Real environment variables win over .env (Node never overwrites them). No .env file is fine (production hosts set env).
try {
  process.loadEnvFile();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
