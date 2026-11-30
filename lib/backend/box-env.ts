/**
 * Canonical environment variables applied to every command run inside a sandbox.
 */
export const BOX_COMMAND_ENV: Readonly<Record<string, string>> = Object.freeze({
  HOME: "/tmp",
  npm_config_cache: "/tmp/.npm",
  PIP_CACHE_DIR: "/tmp/.cache/pip",
  PIP_DISABLE_PIP_VERSION_CHECK: "1",
  PIP_NO_INPUT: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  PATH: "/tmp/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
});
