import { toBackend } from "@/lib/backend";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const handler = (request: Request) => toBackend(request);
export { handler as DELETE, handler as GET, handler as POST };
