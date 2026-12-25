import { WorkPage } from "../customers/work-page";

export const dynamic = "force-dynamic";

export default async function ProductsPage({ searchParams }: { searchParams: Promise<{ archived?: string }> }) {
    return <WorkPage kind="product" archived={(await searchParams).archived === "1"} />;
}
