import { join } from "node:path";
import type { TeamConfig, TeamMember } from "../types.js";
import {
  getTeamDir,
  getTaskDir,
  readJson,
  writeJson,
  removeDir,
  listDirs,
  getDataDir,
} from "../utils/file-utils.js";

function configPath(teamName: string): string {
  return join(getTeamDir(teamName), "config.json");
}

export async function createTeam(
  teamName: string,
  description: string,
): Promise<TeamConfig> {
  const existing = await readJson<TeamConfig>(configPath(teamName));
  if (existing) {
    throw new Error(`Team "${teamName}" already exists`);
  }
  const config: TeamConfig = {
    name: teamName,
    description,
    createdAt: new Date().toISOString(),
    members: [],
  };
  await writeJson(configPath(teamName), config);
  return config;
}

export async function getTeam(teamName: string): Promise<TeamConfig | null> {
  return readJson<TeamConfig>(configPath(teamName));
}

export async function listTeams(): Promise<TeamConfig[]> {
  const teamNames = await listDirs(join(getDataDir(), "teams"));
  const configs: TeamConfig[] = [];
  for (const name of teamNames) {
    const cfg = await readJson<TeamConfig>(configPath(name));
    if (cfg) configs.push(cfg);
  }
  return configs;
}

export async function addMember(
  teamName: string,
  member: TeamMember,
): Promise<TeamConfig> {
  const config = await readJson<TeamConfig>(configPath(teamName));
  if (!config) {
    throw new Error(`Team "${teamName}" not found`);
  }
  if (config.members.some((m) => m.name === member.name)) {
    throw new Error(
      `Member "${member.name}" already exists in team "${teamName}"`,
    );
  }
  config.members.push(member);
  await writeJson(configPath(teamName), config);
  return config;
}

export async function removeMember(
  teamName: string,
  memberName: string,
): Promise<TeamConfig> {
  const config = await readJson<TeamConfig>(configPath(teamName));
  if (!config) {
    throw new Error(`Team "${teamName}" not found`);
  }
  config.members = config.members.filter((m) => m.name !== memberName);
  await writeJson(configPath(teamName), config);
  return config;
}

export async function deleteTeam(teamName: string): Promise<void> {
  await removeDir(getTeamDir(teamName));
  await removeDir(getTaskDir(teamName));
}
