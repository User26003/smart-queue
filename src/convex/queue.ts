import { mutation, query } from "convex/server";
import { v } from "convex/values";
import { ROLES } from "./schema";

// Convex server exports in this installed package are imported via
// named `mutation`/`query`. For safety we also re-export the functions
// in the same style used by src/convex/users.ts.

/**
 * Queue domain helpers.
 *
 * Design notes (Benin public hospital context):
 * - Tickets are issued per hospital. "Number" is a sequential ticket-number
 *   that is globally sequential for MVP simplicity.
 * - SMS/USSD is modeled in-app for the MVP: the patient gets a ticket + ETA
 *   and confirms presence in-app. Real SMS gateways can be wired later through
 *   an action.
 * - Staff mutations are protected by role in the frontend via RequireAuth;
 *   in a production app you would also gate these server-side.
 */

const waitTimeEstimator = (
  waitingCount: number,
  urgentShare: number,
  meanSlotMinutes: number = 6,
): number => {
  const effectiveCount = Math.max(0, waitingCount - 1);
  const urgentPenalty = urgentShare * effectiveCount * 0.4;
  const minutes = (effectiveCount * meanSlotMinutes) - urgentPenalty;
  return Math.max(5, Math.round(minutes));
};

export const hoursSince = (timestampMs: number, refMs: number): number => {
  return (refMs - timestampMs) / 1000 / 60 / 60;
};

export const dateKey = (ms: number): number => {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
};

// ---------- Hospitals ----------

export const getActiveHospitals = mutation(async (ctx) => {
  const rows = await ctx.db
    .query("hospitals", (q) => q.where((h) => h.active))
    .collect();
  return rows;
});

// ---------- Tickets ----------

export const listWaitingTickets = mutation(async (ctx) => {
  const rows = await ctx.db
    .query("tickets", (q) =>
      q.where((t) => t.status === "waiting").sortBy("createdAt"),
    )
    .collect();
  return rows;
});

export const listHospitalWaitingTickets = mutation(
  "listHospitalWaitingTickets",
  (hospitalId: string) => {
    return async (ctx) => {
      const rows = await ctx.db
        .query("tickets", (q) =>
          q
            .where(
              (t) =>
                t.hospitalId === hospitalId && t.status === "waiting",
            )
            .sortBy("createdAt"),
        )
        .collect();
      return rows;
    };
  },
);

export const listRecentTickets = mutation(
  "listRecentTickets",
  (hospitalId: string, limit = 20) => {
    return async (ctx) => {
      const rows = await ctx.db
        .query("tickets", (q) =>
          q.where((t) => t.hospitalId === hospitalId)
            .sortBy("createdAt")
            .take(limit),
        )
        .collect();
      return rows;
    };
  },
);

export const getTicket = mutation(
  "getTicket",
  (ticketId: string) => {
    return async (ctx) => {
      const ticket = await ctx.db.get(ticketId);
      if (!ticket) return null;
      const patient = await ctx.db.get(ticket.patientId);
      return { ...ticket, patient };
    };
  },
);

// ---------- Notifications ----------

export const listPatientNotifications = mutation(
  "listPatientNotifications",
  (patientId: string) => {
    return async (ctx) => {
      const rows = await ctx.db
        .query("notifications", (q) =>
          q.where((n) => n.patientId === patientId),
        )
        .sortBy("deliveredAt");
      const collected = await rows;
      return collected.reverse();
    };
  },
);

// ---------- Stats ----------

export const listDailyStats = mutation(
  "listDailyStats",
  (hospitalId: string) => {
    return async (ctx) => {
      const rows = await ctx.db
        .query("dailyStats", (q) =>
          q.where((s) => s.hospitalId === hospitalId).sortBy("date"),
        )
        .collect();
      return rows;
    };
  },
);

// ---------- Mutations ----------

export const ensurePatient = mutation(async (ctx, args) => {
  const { phone, hospitalId, displayName } = args;

  const existing = await ctx.db
    .query("patients", (q) =>
      q.where(
        (p) => p.phone === phone && p.hospitalId === hospitalId,
      ),
    )
    .first();

  if (existing) {
    if (displayName && !existing.displayName) {
      await ctx.db.patch(existing, { displayName });
    }
    return existing;
  }

  const patient = await ctx.db.insert("patients", {
    phone,
    hospitalId,
    displayName: displayName ?? "",
    createdAt: ctx.now,
  });

  return patient;
});

export const issueTicket = mutation(async (ctx, args) => {
  const { patientId, hospitalId, type } = args;

  const waiting = await ctx.db
    .query("tickets", (q) =>
      q.where(
        (t) =>
          t.hospitalId === hospitalId && t.status === "waiting",
      ),
    )
    .collect();

  const urgentShare =
    waiting.filter((t) => t.type === "urgence").length /
    Math.max(1, waiting.length);
  const etaMinutes = waitTimeEstimator(waiting.length, urgentShare);

  const hospital = await ctx.db.get(hospitalId);
  if (!hospital) throw new Error("Hospital not found");

  const number = hospital.currentServeIndex + 1 + waiting.length;

  const ticket = await ctx.db.insert("tickets", {
    patientId,
    hospitalId,
    number,
    type,
    status: "waiting",
    createdAt: ctx.now,
    etaAt: ctx.now + etaMinutes * 60 * 1000,
  });

  await ctx.db.patch(hospitalId, {
    currentServeIndex: hospital.currentServeIndex + 1,
  });

  await ctx.db.insert("notifications", {
    ticketId: ticket,
    patientId,
    kind: "eta",
    message: `Ticket ${number} (${type}). Temps d'attente estimé: ~${etaMinutes} min.`,
    deliveredAt: ctx.now,
    channel: "inApp",
  });

  return {
    ticket,
    position: waiting.length + 1,
    etaMinutes,
  };
});

export const callNext = mutation(async (ctx, args) => {
  const { hospitalId, servedBy } = args;

  const waiting = await ctx.db
    .query("tickets", (q) =>
      q
        .where(
          (t) =>
            t.hospitalId === hospitalId && t.status === "waiting",
        )
        .sortBy("createdAt"),
    )
    .collect();

  if (waiting.length === 0) {
    return { called: null };
  }

  const urgent = waiting.filter((t) => t.type === "urgence");
  const chosen = urgent.length > 0 ? urgent[0] : waiting[0];

  await ctx.db.patch(chosen._id, {
    status: "called",
    calledAt: ctx.now,
  });

  await ctx.db.insert("notifications", {
    ticketId: chosen._id,
    patientId: chosen.patientId,
    kind: "called",
    message: `C'est votre tour. Ticket ${chosen.number}. Présentez-vous au guichet.`,
    deliveredAt: ctx.now,
    channel: "inApp",
  });

  await ctx.db.patch(hospitalId, {
    lastServeAt: ctx.now,
  });

  return { called: chosen._id };
});

export const markPresent = mutation(async (ctx, args) => {
  const { ticketId } = args;
  const ticket = await ctx.db.get(ticketId);
  if (!ticket) throw new Error("Ticket not found");
  if (ticket.status !== "called" && ticket.status !== "waiting") {
    throw new Error("Ticket is not waiting or called");
  }

  await ctx.db.patch(ticketId, {
    status: "present",
    presentAt: ctx.now,
  });

  await ctx.db.insert("notifications", {
    ticketId,
    patientId: ticket.patientId,
    kind: "presentIn30",
    message: "Present. Votre consultation commencera sous peu.",
    deliveredAt: ctx.now,
    channel: "inApp",
  });

  return { ticket: ticketId };
});

export const markServed = mutation(async (ctx, args) => {
  const { ticketId, servedBy } = args;
  const ticket = await ctx.db.get(ticketId);
  if (!ticket) throw new Error("Ticket not found");
  if (ticket.status !== "present" && ticket.status !== "called") {
    throw new Error("Ticket must be present or called before serving");
  }

  const waitMinutes =
    ticket.presentAt
      ? (ticket.presentAt - ticket.createdAt) / 1000 / 60
      : ticket.calledAt
        ? (ticket.calledAt - ticket.createdAt) / 1000 / 60
        : 0;

  await ctx.db.patch(ticketId, {
    status: "served",
    servedAt: ctx.now,
    servedBy: servedBy ?? "",
  });

  await ctx.db.insert("notifications", {
    ticketId,
    patientId: ticket.patientId,
    kind: "served",
    message: `Ticket ${ticket.number}: consultation terminée.`,
    deliveredAt: ctx.now,
    channel: "inApp",
  });

  const day = dateKey(ticket.createdAt);
  const existing = await ctx.db
    .query("dailyStats", (q) =>
      q.where(
        (s) => s.hospitalId === ticket.hospitalId && s.date === day,
      ),
    )
    .first();

  if (existing) {
    const urgentShare = ticket.type === "urgence" ? 1 : 0;
    await ctx.db.patch(existing._id, {
      totalIssued: existing.totalIssued + 0,
      totalServed: existing.totalServed + 1,
      avgWaitMinutes:
        existing.avgWaitMinutes
          ? (existing.avgWaitMinutes + waitMinutes) / 2
          : waitMinutes,
      urgentShare: existing.urgentShare + urgentShare,
    });
  } else {
    await ctx.db.insert("dailyStats", {
      hospitalId: ticket.hospitalId,
      date: day,
      totalIssued: 0,
      totalServed: 1,
      avgWaitMinutes: waitMinutes,
      urgentShare: ticket.type === "urgence" ? 1 : 0,
    });
  }

  return { ticket: ticketId };
});

export const confirmPresence = mutation(async (ctx, args) => {
  const { ticketId } = args;
  const ticket = await ctx.db.get(ticketId);
  if (!ticket) throw new Error("Ticket not found");
  if (ticket.status !== "waiting" && ticket.status !== "called") {
    throw new Error("Ticket is no longer waiting/called");
  }

  await ctx.db.patch(ticketId, {
    status: "present",
    presentAt: ctx.now,
  });

  await ctx.db.insert("notifications", {
    ticketId,
    patientId: ticket.patientId,
    kind: "presentIn30",
    message: "Présent dans la file. Votre tour arrive sous peu.",
    deliveredAt: ctx.now,
    channel: "inApp",
  });

  return { ticket: ticketId };
});

export const markNoShow = mutation(async (ctx, args) => {
  const { ticketId } = args;
  const ticket = await ctx.db.get(ticketId);
  if (!ticket) throw new Error("Ticket not found");

  await ctx.db.patch(ticketId, {
    status: "noShow",
  });

  return { ticket: ticketId };
});

export const seedDefaultHospitals = mutation(async (ctx) => {
  const existing = await ctx.db
    .query("hospitals", (q) => q.where((h) => h.active))
    .first();

  if (existing) return;

  const hospitals = [
    {
      name: "CNHU de Cotonou",
      shortCode: "CNHU",
      city: "Cotonou",
      address: "Cotonou, Bénin",
      active: true,
      currentServeIndex: 0,
      lastServeAt: null,
      createdAt: ctx.now,
    },
    {
      name: "CHU-MEL",
      shortCode: "CHU-MEL",
      city: "Cotonou",
      address: "Cotonou, Bénin",
      active: true,
      currentServeIndex: 0,
      lastServeAt: null,
      createdAt: ctx.now,
    },
    {
      name: "Hôpital de zone — Lokossa",
      shortCode: "LOKO",
      city: "Lokossa",
      address: "Lokossa, Bénin",
      active: true,
      currentServeIndex: 0,
      lastServeAt: null,
      createdAt: ctx.now,
    },
    {
      name: "Hôpital de zone — Parakou",
      shortCode: "PARA",
      city: "Parakou",
      address: "Parakou, Bénin",
      active: true,
      currentServeIndex: 0,
      lastServeAt: null,
      createdAt: ctx.now,
    },
    {
      name: "Hôpital de zone — Djougou",
      shortCode: "DJOU",
      city: "Djougou",
      address: "Djougou, Bénin",
      active: true,
      currentServeIndex: 0,
      lastServeAt: null,
      createdAt: ctx.now,
    },
  ];

  for (const h of hospitals) {
    await ctx.db.insert("hospitals", h);
  }
});

// ---------- Exported queue object ----------

export const queue = {
  ensurePatient,
  issueTicket,
  callNext,
  markPresent,
  markServed,
  confirmPresence,
  markNoShow,
  seedDefaultHospitals,
};

// ---------- Queries (exported for convenience) ----------

export const queueQuery = {
  getHospital: mutation(
    "getHospital",
    (hospitalId: string) => {
      return async (ctx) => {
        return await ctx.db.get(hospitalId);
      };
    },
  ),
  getWaitingCount: mutation(
    "getWaitingCount",
    (hospitalId: string) => {
      return async (ctx) => {
        const count = await ctx.db
          .query("tickets", (q) =>
            q.where(
              (t) =>
                t.hospitalId === hospitalId && t.status === "waiting",
            ),
          )
          .length();
        return count;
      };
    },
  ),
  getHospitalEta: mutation(
    "getHospitalEta",
    (hospitalId: string) => {
      return async (ctx) => {
        const waiting = await ctx.db
          .query("tickets", (q) =>
            q.where(
              (t) =>
                t.hospitalId === hospitalId && t.status === "waiting",
            ),
          )
          .collect();

        const urgentShare =
          waiting
            .filter((t) => t.type === "urgence")
            .length / Math.max(1, waiting.length);
        return waitTimeEstimator(waiting.length, urgentShare);
      };
    },
  ),
};
