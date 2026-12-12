import { customerTicketEntry } from "../../legacy-entry";

export async function GET(_request: Request, {params}:{params:Promise<{id:string}>}) {
  return customerTicketEntry((await params).id);
}
