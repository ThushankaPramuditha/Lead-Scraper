import { getAuthenticatedUser } from "./supabase-auth";

export async function requireAuthenticatedUser() {
  return getAuthenticatedUser();
}
