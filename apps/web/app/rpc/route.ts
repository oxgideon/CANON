import { toBackend } from "@/lib/backend";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
/** The backend decides which methods of the chain get through. */
export const POST = (request: Request) => toBackend(request);
