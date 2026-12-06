import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PublicPayClient } from "../../public-pay-client";

export const metadata: Metadata = {
  title: "Secure Payment — QC Warehouse",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function PublicPayPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) notFound();
  return <PublicPayClient token={token} />;
}
