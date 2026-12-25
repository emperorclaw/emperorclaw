import { WorkPage } from "./work-page";

export const dynamic = "force-dynamic";

export default async function CustomersPage({ searchParams }: { searchParams: Promise<{ archived?: string }> }) {
    return <WorkPage kind="client" archived={(await searchParams).archived === "1"} />;
}
