import { handleApiRequest } from '@/server/api/v1';

// The REST API (#426): every method goes through one handler, which matches the route itself
type Params = { params: Promise<{ path: string[] }> };

async function handle(req: Request, { params }: Params) {
  return handleApiRequest(req, (await params).path);
}

export { handle as GET, handle as POST, handle as PATCH, handle as DELETE, handle as PUT };
