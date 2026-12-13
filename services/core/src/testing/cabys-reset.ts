import { sql } from "drizzle-orm";
import type { CoreDatabase } from "../db/client";
import {
  cabysCatalogVersions,
  cabysCodes,
  cabysDriftEvents,
  electronicInvoiceArtifacts,
  electronicInvoiceEvents,
  electronicInvoiceLines,
  electronicInvoices,
  webhookDeliveries,
} from "../db/schema";

/**
 * Wipe every table an integration suite's catalog state can couple to, in FK
 * order.
 *
 * Suites used to delete only the catalog tables and hope nothing referenced
 * them. That hope failed twice in practice: a Hacienda-gate run leaves real
 * invoices whose `cabys_catalog_version_id` blocks `DELETE FROM
 * cabys_catalog_versions`, and the failure surfaces as a wrong-rate or FK
 * error pointing anywhere but at the cause. This reset is TOTAL on purpose --
 * these suites run against a disposable local database -- so no row any other
 * suite or gate run left behind can leak into this one's lookups.
 *
 * Children before parents:
 *   deliveries -> invoices -> (artifacts/events/lines) -> drift events -> codes -> versions
 */
export async function resetCabysCoupledTables(db: CoreDatabase): Promise<void> {
  // electronic_invoice_events is append-only by trigger (a fiscal guarantee).
  // A disposable test database may bypass that
  // guard inside one transaction via session_replication_role -- requires a
  // superuser role, which is exactly what local/dev databases run as and
  // production must never grant.
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.delete(webhookDeliveries);
    await tx.delete(electronicInvoiceArtifacts);
    await tx.delete(electronicInvoiceEvents);
    await tx.delete(electronicInvoiceLines);
    await tx.delete(electronicInvoices);
    await tx.delete(cabysDriftEvents);
    await tx.delete(cabysCodes);
    await tx.delete(cabysCatalogVersions);
  });
}
