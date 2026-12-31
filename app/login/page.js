import { redirect } from "next/navigation";
import LoginForm from "../../components/login-form";
import { getAuthenticatedUser } from "../../lib/supabase-auth";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const user = await getAuthenticatedUser();

  if (user) {
    redirect("/");
  }

  return <LoginForm />;
}
