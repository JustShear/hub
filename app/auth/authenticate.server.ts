import { db } from "~/lib/db.server";
import { verifyPassword } from "~/auth/password.server";

// Kept separate from staff-session.server.ts so credential verification is
// testable against the real database without needing a Request/Response.
//
// The sign-in name is stored in StaffUser.email, but it does not have to be an
// email address: a plain username ("dakota") works the same way. Nothing ever
// sends mail to it - it is only the login name and the label in the user menu.
// Matched ignoring case and surrounding spaces, so "Dakota " still finds "dakota".
export async function authenticateStaffUser(
  shopId: string,
  loginName: string,
  password: string,
): Promise<{ id: string } | null> {
  const staffUser = await db.staffUser.findFirst({
    where: { shopId, email: { equals: loginName.trim(), mode: "insensitive" } },
  });

  if (!staffUser?.isActive) {
    return null;
  }

  const isValid = await verifyPassword(password, staffUser.passwordHash);
  if (!isValid) {
    return null;
  }

  return { id: staffUser.id };
}
