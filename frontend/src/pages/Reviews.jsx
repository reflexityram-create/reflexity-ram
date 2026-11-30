import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { StoreReviewsSection } from "@/components/CustomerReviews";
import { reviewsApi } from "@/lib/api";
import { EMPTY_REVIEWS, normalizeStoreReviews } from "@/lib/reviews";
import { useSEO } from "@/lib/seo";

export default function Reviews() {
  useSEO({ title: "Reviews", description: "Customer feedback from verified buyers of Reflexity RAM.", path: "/reviews" });
  const [data, setData] = useState(EMPTY_REVIEWS);
  const [status, setStatus] = useState("loading");
  useEffect(() => {
    let active = true;
    reviewsApi.store().then((r) => {
      if (active) { setData(normalizeStoreReviews(r.data)); setStatus("ready"); }
    }).catch(() => active && setStatus("error"));
    return () => { active = false; };
  }, []);
  return <><Header /><main className="container-tight pt-28 pb-8">
    <Link to="/shop" className="text-sm underline underline-offset-4" style={{ color: "var(--fg-muted)" }}>Browse RAM</Link>
    <h1 className="text-3xl sm:text-5xl font-semibold tracking-tight mt-5">Reviews</h1>
    <p className="mt-4 max-w-2xl leading-relaxed" style={{ color: "var(--fg-muted)" }}>Feedback from verified buyers of our server memory.</p>
    {data.summary.count > 0 ? <StoreReviewsSection data={data} number="01" showAll={false} /> : <p className="mt-8 text-sm" role="status">{status === "loading" ? "Loading customer reviews…" : status === "error" ? "Customer reviews are temporarily unavailable. Please try again later." : "No published customer reviews yet."}</p>}
  </main><Footer /></>;
}
