import { WorkPage } from "../../customers/work-page";

export const dynamic = "force-dynamic";

/** A type of area the company added itself: Locations, Cases, Services… */
export default async function AreaTypePage({ params, searchParams }: { params: Promise<{ type: string }>; searchParams: Promise<{ archived?: string }> }) {
    return <WorkPage kind={decodeURIComponent((await params).type)} archived={(await searchParams).archived === "1"} />;
}
