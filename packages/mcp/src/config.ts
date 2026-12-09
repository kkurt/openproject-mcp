/** MCP server configuration, loaded from environment variables. */

export interface McpConfig {
  url: string;
  apiKey: string;
  /** When true, write tools refuse to mutate (dryRun previews are still allowed). */
  readOnly: boolean;
  /** Status names whose transitions always require human approval (case-insensitive). */
  protectedTransitions: string[];
  /** Status a work package moves to when start_work_package is called. */
  startStatus: string;
}

export const DEFAULT_PROTECTED_TRANSITIONS = ['Closed', 'Rejected'];
export const DEFAULT_START_STATUS = 'In progress';

function parseBool(value: string | undefined): boolean {
  if (!value) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Build config from environment; throws if required values are missing. */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const url = env.OPENPROJECT_URL?.trim();
  const apiKey = env.OPENPROJECT_API_KEY?.trim();
  if (!url) throw new Error('OPENPROJECT_URL environment variable is required');
  if (!apiKey) throw new Error('OPENPROJECT_API_KEY environment variable is required');

  // Unset -> defaults; set but empty -> nothing is protected.
  const protectedRaw = env.OPENPROJECT_PROTECTED_TRANSITIONS;
  const protectedTransitions =
    protectedRaw === undefined
      ? [...DEFAULT_PROTECTED_TRANSITIONS]
      : protectedRaw.split(',').map((s) => s.trim()).filter(Boolean);

  return {
    url,
    apiKey,
    readOnly: parseBool(env.OPENPROJECT_READONLY),
    protectedTransitions,
    startStatus: env.OPENPROJECT_START_STATUS?.trim() || DEFAULT_START_STATUS,
  };
}
