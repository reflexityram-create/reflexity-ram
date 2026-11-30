import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Stars, StoreReviewsSection } from "@/components/CustomerReviews";
import { reviewsApi } from "@/lib/api";
import { EMPTY_REVIEWS, normalizeStoreReviews } from "@/lib/reviews";
import { useStock } from "@/lib/useStock";
import { useSEO } from "@/lib/seo";
import { imageUrl } from "@/lib/imageUrl";

const EXAMPLES = [
  { name: "Daniel Mercer", initials: "DM", title: "A straightforward server upgrade", body: "The part number made it easy to match the memory to my server. The module arrived carefully packed and was recognised on the first boot." },
  { name: "Sarah Bennett", initials: "SB", title: "Exactly the memory I needed", body: "Clear specifications helped me choose the right ECC memory. Installation was simple, and the additional capacity gave my virtual machines more room." },
  { name: "Marcus Chen", initials: "MC", title: "Well packed and ready to install", body: "I checked the module type against my workstation before ordering. Everything matched the listing, and the memory passed my checks after installation." },
];

export default function Reviews() {
  useSEO({ title: "Reviews", description: "Customer feedback and clearly labelled demo review examples for Reflexity RAM.", path: "/reviews" });
  const [data, setData] = useState(EMPTY_REVIEWS);
  const [status, setStatus] = useState("loading");
  const { catalog, loading } = useStock(100);
  const products = catalog.filter((p) => p.stock !== "out" && Number(p.stockQuantity) > 0).slice(0, 3);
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
    <p className="mt-4 max-w-2xl leading-relaxed" style={{ color: "var(--fg-muted)" }}>Feedback from our buyers, plus a preview of how future reviews can look.</p>
    {data.summary.count > 0 ? <StoreReviewsSection data={data} number="01" showAll={false} /> : <p className="mt-8 text-sm" role="status">{status === "loading" ? "Loading customer reviews…" : status === "error" ? "Customer reviews are temporarily unavailable. Please try again later." : "No published customer reviews yet."}</p>}
    <section className="mt-12 border-t pt-8" style={{ borderColor: "var(--border)" }} aria-labelledby="demo-reviews-title">
      <div className="flex flex-wrap items-center gap-3"><h2 id="demo-reviews-title" className="text-2xl font-semibold tracking-tight">Demo reviews</h2><span className="pill text-xs">Preview only</span></div>
      <p className="mt-3 max-w-2xl text-sm leading-relaxed" style={{ color: "var(--fg-muted)" }}>These are fictional examples with invented names, not customer testimonials. They are excluded from store ratings and verified review counts. Product links show current inventory.</p>
      {loading && <p className="mt-6 text-sm" role="status">Loading current stock…</p>}
      {!loading && !products.length && <p className="mt-6 text-sm">Demo examples will appear when current stock is available.</p>}
      <div className="grid md:grid-cols-3 gap-5 mt-6">
        {products.map((product, index) => {
          const example = EXAMPLES[index];
          return <article key={product.slug} className="glass-soft rounded-xl overflow-hidden flex flex-col" data-testid="demo-review">
            <Link to={`/shop/${product.slug}`} className="block bg-white p-5 h-40">
              {product.images?.[0] && <img src={imageUrl(product.images[0], { width: 640, trim: true })} alt={product.name} className="w-full h-full object-contain" width="640" height="240" loading="lazy" />}
            </Link>
            <div className="p-5 flex flex-col flex-1">
              <div className="flex items-center justify-between gap-2"><span aria-label="Example rating: 5 out of 5"><Stars rating={5} /></span><span className="text-xs font-medium" style={{ color: "var(--fg-muted)" }}>Fictional demo</span></div>
              <h3 className="mt-4 font-semibold text-lg leading-snug">{example.title}</h3>
              <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--fg-muted)" }}>{example.body}</p>
              <div className="flex items-center gap-3 mt-6"><span aria-hidden="true" className="rounded-full w-10 h-10 flex items-center justify-center bg-black/5 dark:bg-white/10 text-xs font-semibold">{example.initials}</span><div><p className="text-sm font-medium">{example.name}</p><p className="text-xs" style={{ color: "var(--fg-muted)" }}>Demo reviewer</p></div></div>
              <Link to={`/shop/${product.slug}`} className="mt-5 pt-4 border-t text-xs leading-relaxed underline underline-offset-4 break-words" style={{ borderColor: "var(--border)", color: "var(--fg-muted)" }}>{product.name}</Link>
            </div>
          </article>;
        })}
      </div>
    </section>
  </main><Footer /></>;
}
