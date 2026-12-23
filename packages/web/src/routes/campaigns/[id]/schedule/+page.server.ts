import { error, fail, redirect } from "@sveltejs/kit";
import {
  REMINDER_LEAD_MS,
  WEEKDAYS,
  getCampaignDetail,
  getCampaignReminder,
  getRecapRotation,
  isRecapAssignmentCurrent,
  nextSessionAfter,
  normalizeTimeZone,
  parseTimeOfDay,
  setCampaignReminderSchedule,
  setRecapRotation,
  skipCampaignRecapper,
} from "@rainbot/db";
import { requireCampaignManager as requireScheduleAccess } from "$lib/server/campaign-access";
import { loginHref } from "$lib/login";
import type { Actions, PageServerLoad } from "./$types";

function formatSessionTime(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(instant);
}

function formatClockTime(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  }).format(instant);
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  if (!locals.user) {
    throw redirect(303, loginHref(url));
  }
  const [, campaign, reminder, rotation] = await Promise.all([
    requireScheduleAccess(params.id, locals.user.id),
    getCampaignDetail(params.id),
    getCampaignReminder(params.id),
    getRecapRotation(params.id),
  ]);
  if (!campaign) throw error(404, "Campaign not found.");

  const timeZone = reminder?.schedule?.timeZone;
  const nextSession =
    reminder?.nextSessionAt && timeZone
      ? {
          session: formatSessionTime(reminder.nextSessionAt, timeZone),
          reminder: formatClockTime(
            new Date(reminder.nextSessionAt.getTime() - REMINDER_LEAD_MS),
            timeZone,
          ),
        }
      : null;

  // The member on recap duty, once the reminder for a session has gone out
  // and until that session is over.
  const recapper =
    reminder?.recapUserId && reminder.recapSessionAt && isRecapAssignmentCurrent(reminder)
      ? {
          userId: reminder.recapUserId,
          username:
            rotation.find((member) => member.userId === reminder.recapUserId)?.username ??
            "A former member",
          session: formatSessionTime(reminder.recapSessionAt, timeZone ?? "UTC"),
          sessionAt: reminder.recapSessionAt.toISOString(),
        }
      : null;

  return {
    campaign: { id: campaign.id, name: campaign.name },
    reminder: reminder ? { channelName: reminder.channelName, schedule: reminder.schedule } : null,
    recapper,
    nextSession,
    rotation: rotation.map((member) => ({
      ...member,
      lastRecapped: member.lastRecappedAt
        ? member.lastRecappedAt.toLocaleDateString("en-US", {
            timeZone: timeZone ?? "UTC",
            month: "short",
            day: "numeric",
          })
        : null,
    })),
    weekdays: WEEKDAYS,
  };
};

export const actions: Actions = {
  // The web version of /skip-recapper.
  skip: async ({ request, params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to manage the schedule.");
    await requireScheduleAccess(params.id, locals.user.id);
    // Whom the page showed, so that sending it again after an error, or two
    // people at once, skip one person.
    const formData = await request.formData();
    const recapUserId = String(formData.get("recapper") ?? "");
    const recapSessionAt = new Date(String(formData.get("sessionAt") ?? ""));
    // A page from before it said whom it shows doesn't tell either.
    const result =
      recapUserId && !Number.isNaN(recapSessionAt.getTime())
        ? await skipCampaignRecapper(params.id, new Date(), { recapUserId, recapSessionAt })
        : ({ status: "changed" } as const);
    if (result.status === "changed") {
      return fail(409, {
        message:
          "This page was out of date, so Libby didn't skip anyone. It now shows who is on recap duty.",
      });
    }
    if (result.status === "no-recapper") {
      return fail(400, {
        message: "Nobody is on recap duty yet. A recapper is picked when the reminder goes out.",
      });
    }
    if (result.status === "session-over") {
      return fail(400, {
        message:
          "That session is over, so there is no recap duty to skip. The next recapper is picked when the next reminder goes out.",
      });
    }
    return { skipped: true };
  },
  save: async ({ request, params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to manage the schedule.");
    await requireScheduleAccess(params.id, locals.user.id);

    const formData = await request.formData();
    const dayOfWeek = Number(formData.get("day"));
    const minuteOfDay = parseTimeOfDay(String(formData.get("time") ?? ""));
    const timeZone = normalizeTimeZone(String(formData.get("timeZone") ?? ""));
    if (!Number.isInteger(dayOfWeek) || !WEEKDAYS[dayOfWeek]) {
      return fail(400, { message: "Pick the day of the week your group plays." });
    }
    if (minuteOfDay === null) return fail(400, { message: "Enter the session start time." });
    if (!timeZone) return fail(400, { message: "Pick a valid time zone." });

    const members = await getRecapRotation(params.id);
    const memberIds = new Set(members.map((member) => member.userId));
    const recapUserIds = formData
      .getAll("recap")
      .filter((id): id is string => typeof id === "string" && memberIds.has(id));

    const schedule = { dayOfWeek, minuteOfDay, timeZone };
    // The first session is the next one whose reminder is still ahead of us.
    const nextSessionAt = nextSessionAfter(schedule, new Date(Date.now() + REMINDER_LEAD_MS));
    const saved = await setCampaignReminderSchedule(params.id, schedule, nextSessionAt);
    if (!saved) {
      return fail(400, { message: "Run /reminder in Discord first to choose the channel." });
    }
    await setRecapRotation(params.id, recapUserIds);

    return { saved: true };
  },
};
