import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { heartbeatRunEvents, type Db } from "@paperclipai/db";

/** Normalized evidence from historical controller events whose final run code
 * can be a generic interruption. Provider output is not evidence. */
export async function readNativePreTurnPayloadRefusalRunIds(db: Db, companyId: string, runIds: string[]) {
  // Read the controller's immutable transition, not arbitrary output or the
  // later exit code. A provider turn that already started rules it out.
  if (!runIds.length) return new Set<string>();
  const evidence = await db.selectDistinct({ runId: heartbeatRunEvents.runId })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      inArray(heartbeatRunEvents.runId, runIds),
      eq(heartbeatRunEvents.eventType, "lifecycle"),
      eq(heartbeatRunEvents.stream, "system"),
      isNull(heartbeatRunEvents.sourceInstanceId),
      eq(heartbeatRunEvents.message, "native session transport interrupted; same-run resume persisted"),
      sql`${heartbeatRunEvents.payload}#>>'{failureDetail,message}' =
        'Durable PRP command journal bound exceeded: command_payload_too_large.'`,
      sql`not exists (select 1 from ${heartbeatRunEvents} started
        where started.company_id = ${heartbeatRunEvents.companyId}
          and started.run_id = ${heartbeatRunEvents.runId}
          and started.event_type = 'turn.started' and started.seq < ${heartbeatRunEvents.seq})`,
    ));
  return new Set(evidence.map(row => row.runId));
}
