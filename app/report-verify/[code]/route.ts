import { reportVerificationEntry } from "../../legacy-entry";

export async function GET(_request: Request, {params}:{params:Promise<{code:string}>}) {
  return reportVerificationEntry((await params).code);
}
