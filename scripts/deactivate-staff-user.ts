// One-off tool: deactivates a staff account so the person can no longer sign in.
// There is no in-app staff-management UI yet (see scripts/create-staff-user.ts).
//
// Deliberately a deactivation, not a delete: the person's name is recorded on
// past notes, proof versions, activity history and assignments, and deleting
// the row would turn all of that into "Unknown staff member". A deactivated
// account:
//   - can't sign in, and any open session ends on its next page load;
//   - disappears from the assignee pickers and filter lists;
//   - keeps its name on everything it ever did.
//
// Orders still ASSIGNED to the person stay assigned until someone reassigns
// them; this script prints how many so nothing is left unnoticed.
//
// Usage:
//   npm run db:deactivate-staff -- "ebony@justshear.com"   (or a plain username)

import { db } from "../app/lib/db.server";

async function main() {
  const email = process.argv[2];
  if (!email) {
    console.error('Usage: npm run db:deactivate-staff -- "email@example.com"');
    process.exitCode = 1;
    return;
  }

  const shop = await db.shop.findFirstOrThrow();
  const staffUser = await db.staffUser.findFirst({
    where: { shopId: shop.id, email: { equals: email.trim(), mode: "insensitive" } },
  });
  if (!staffUser) {
    const others = await db.staffUser.findMany({
      where: { shopId: shop.id },
      select: { email: true, name: true, isActive: true },
      orderBy: { name: "asc" },
    });
    console.error(`No staff user "${email}". Existing accounts:`);
    for (const other of others) {
      console.error(`  ${other.name} <${other.email}>${other.isActive ? "" : " (already inactive)"}`);
    }
    process.exitCode = 1;
    return;
  }
  if (!staffUser.isActive) {
    console.log(`"${email}" (${staffUser.name}) is already deactivated - nothing to do.`);
    return;
  }

  await db.staffUser.update({ where: { id: staffUser.id }, data: { isActive: false } });

  const openAssignments = await db.orderAssignment.count({
    where: {
      staffUserId: staffUser.id,
      unassignedAt: null,
      order: { workflowStatus: { notIn: ["FULFILLED", "CANCELLED", "ARCHIVED"] } },
    },
  });
  console.log(`Deactivated "${email}" (${staffUser.name}); they can no longer sign in.`);
  console.log(
    openAssignments > 0
      ? `Heads up: ${openAssignments} active order(s) are still assigned to them - reassign those from each order's Assignment control.`
      : "They have no active orders assigned.",
  );
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
