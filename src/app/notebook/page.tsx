import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import NotebookClient from "./NotebookClient";

export const dynamic = "force-dynamic";

export default async function NotebookPage() {
  const user = await currentUser();
  if (!user) redirect("/login?next=/notebook");
  return <NotebookClient />;
}
