import { estimateRedirect } from "../../public-estimate-entry";

export function GET(request: Request) {
  return estimateRedirect(request, "zh-CN");
}
