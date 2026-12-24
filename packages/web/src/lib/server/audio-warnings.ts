import {
  audioLimit,
  audioLimitWarning,
  getDifferingAudioLimits,
  type ServiceAudioLimit,
} from "@rainbot/db";
import { keepsFor } from "$lib/audio-kept";

export interface AudioWarning {
  key: string;
  title: string;
  text: string;
}

const SERVICES = { web: "web app", worker: "worker", discord: "bot" } as const;

function differing(limits: ServiceAudioLimit[]): string {
  const each = Object.entries(SERVICES).flatMap(([service, name]) => {
    const limit = limits.find((entry) => entry.service === service);
    return limit ? [`${name} ${limit.days === null ? "no limit" : keepsFor(limit.days)}`] : [];
  });
  return `Libby's services don't agree on how long audio is kept: ${each.join(", ")}. Set AUDIO_KEEP_DAYS to the bucket's number for all three and restart them.`;
}

// What is wrong with AUDIO_KEEP_DAYS, for the failures page and the badge that
// counts it. Each stays until the setting is changed, so none is ever handled.
export async function audioWarnings(): Promise<AudioWarning[]> {
  const { problem } = audioLimit();
  const limits = await getDifferingAudioLimits();
  return [
    ...(problem ? [{ key: problem.kind, ...audioLimitWarning(problem) }] : []),
    ...(limits ? [{ key: "differ", title: "Audio limits differ", text: differing(limits) }] : []),
  ];
}
