import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Check } from "lucide-react";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import ProductCard from "@/components/ProductCard";
import { isPublicServerRam, isStorage, pickFeatured } from "@/lib/catalog";
import { imageSrcSet, imageUrl } from "@/lib/imageUrl";
import {
  formatStorePrice,
  formatStorePriceWithCode,
  LARGE_ORDER_MIN_STICKS,
  LARGE_ORDER_SHIPPING_PRICE,
  STANDARD_SHIPPING_PRICE,
  STORE_CURRENCY_CODE,
} from "@/lib/currency";
import { useSEO } from "@/lib/seo";
import { useStock } from "@/lib/useStock";
import { reviewsApi } from "@/lib/api";
import { EMPTY_REVIEWS, normalizeStoreReviews } from "@/lib/reviews";
import { RatingSummary, StoreReviewsSection } from "@/components/CustomerReviews";

/**
 * Storefront home: the headline and trust points on the left, the featured
 * stick on the right (the admin's "Feature on the home page" pick, else the
 * highest-priced stick in stock), then the rest of the inventory.
 */
const TRUST = ["Tested or factory sealed", "Ships in 1–3 business days", "30-day returns", "Secure checkout by Stripe"];

function FeaturedProduct({ p }) {
  const image = p.images?.[0];
  const specs = [p.generation, p.formFactor, p.capacityLabel, p.speedLabel].filter(Boolean);
  const shortName = [p.brand, p.capacityLabel, p.generation, p.formFactor].filter(Boolean).join(" ");
  const sealed = /sealed/i.test(p.name || "");
  return (
    <Link
      to={`/shop/${p.slug}`}
      className="glass card-hover rounded-2xl overflow-hidden flex flex-col"
      style={{ textDecoration: "none" }}
      data-testid="home-featured"
    >
      <div className="relative bg-white aspect-[5/2] px-6 pt-10 pb-4 sm:px-9 sm:pt-12 sm:pb-6">
        {image && (
          <img
            src={imageUrl(image, { width: 1280, trim: true })}
            srcSet={imageSrcSet(image, undefined, { trim: true })}
            sizes="(min-width: 1024px) 45vw, 92vw"
            alt={p.name}
            className="w-full h-full object-contain"
            width="1280"
            height="400"
            loading="eager"
            fetchPriority="high"
            decoding="async"
          />
        )}
        <span className="absolute top-3 left-3 pill pill-amber pill-on-photo text-[10px] py-0.5 px-2">Featured</span>
      </div>
      <div className="p-5 sm:p-6">
        <div className="mono text-[10px] sm:text-[11px] tracking-widest uppercase" style={{ color: "var(--fg-faint)" }}>
          {specs.join(" · ")}
        </div>
        <div className="mt-1.5 text-[22px] sm:text-[26px] font-bold tracking-tight leading-tight text-white">{shortName}</div>
        <div className="mt-1 text-[13px] line-clamp-1" style={{ color: "var(--fg-muted)" }}>{p.name}</div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[28px] font-bold tracking-tight">{formatStorePrice(p.price)}</span>
            <span className="text-[11px]" style={{ color: "var(--fg-muted)" }}>{STORE_CURRENCY_CODE}</span>
          </div>
          <span className="btn-primary">{isStorage(p) ? "View this SSD" : "View this stick"} <ArrowRight size={15} /></span>
        </div>
        <div className="mt-2 inline-flex items-center gap-1.5 text-[12px]" style={{ color: "var(--fg-muted)" }}>
          <span className={`dot ${p.stock === "low" ? "dot-amber" : "dot-green"}`} />
          {p.stockLabel} · {sealed ? "Factory sealed, unopened" : isStorage(p) ? p.condition : "Tested before listing"}
        </div>
      </div>
    </Link>
  );
}

// Closes the inventory grid: it takes whatever is left of the last row (two columns on phones, three on desktop).
function BulkTile({ count }) {
  const phone = count % 2 === 0 ? "col-span-2" : "col-span-1";
  const desktop = ["lg:col-span-3", "lg:col-span-2", "lg:col-span-1"][count % 3];
  return (
    <Link
      to="/wholesale"
      className={`callout-brand card-hover rounded-xl p-4 sm:p-6 flex flex-col justify-center gap-2 ${phone} ${desktop}`}
      data-testid="home-bulk"
    >
      <span className="callout-title text-[15px] sm:text-lg font-semibold tracking-tight">Buying in volume?</span>
      <span className="callout-body text-[13px] sm:text-[14px] leading-snug">Tell us the part number and quantity.</span>
      <span className="callout-title mt-1 inline-flex items-center gap-1.5 text-[13px] sm:text-[14px] font-semibold">
        Get bulk pricing <ArrowRight size={15} aria-hidden="true" />
      </span>
    </Link>
  );
}

export default function Home() {
  useSEO({
    title: "Server RAM in Canada — Tested DDR4 & DDR5",
    description:
      "Tested Server RAM, including individual modules and small lots, shipped from Toronto.",
  });
  const { loading, products } = useStock(6);
  const publicProducts = products.filter(isPublicServerRam);
  const featured = pickFeatured(publicProducts);
  const rest = publicProducts.filter((p) => p !== featured);
  const [storeReviews, setStoreReviews] = useState(EMPTY_REVIEWS);

  useEffect(() => {
    const controller = new AbortController();
    reviewsApi.store({ signal: controller.signal })
      .then(({ data }) => setStoreReviews(normalizeStoreReviews(data)))
      .catch(() => {});
    return () => controller.abort();
  }, []);

  return (
    <>
      <Header />
      <main className="page" data-testid="home-page">
        <section>
          <div className="container-tight pt-4 sm:pt-10 pb-4">
            <div className="grid lg:grid-cols-[1fr_1.1fr] gap-8 lg:gap-12 items-center">
              <div>
                <div className="section-label mb-4">
                  Server RAM &amp; SSDs · Toronto
                </div>
                <h1 className="display-2 max-w-[15ch]">
                  Memory that's been <span className="hl">tested first.</span>
                </h1>
                {storeReviews.summary.count > 0 && (
                  <a href="#reviews" className="mt-4 inline-flex min-h-11 items-center gap-2 underline-offset-4 hover:underline" data-testid="home-rating">
                    <RatingSummary summary={storeReviews.summary} />
                  </a>
                )}
                <p className="mt-5 text-[15px] max-w-[34rem]" style={{ color: "var(--fg-muted)" }}>
                  Ships from Toronto to Canada and 70+ countries.{" "}
                  {formatStorePriceWithCode(STANDARD_SHIPPING_PRICE, 0)} flat in Canada ({formatStorePriceWithCode(LARGE_ORDER_SHIPPING_PRICE, 0)} for {LARGE_ORDER_MIN_STICKS}+ sticks); abroad, Canada Post's price at checkout.
                </p>
                <div className="mt-6 flex flex-wrap gap-3">
                  <Link to="/shop" className="btn-primary">Shop all <ArrowRight size={15} /></Link>
                  <Link to="/wholesale" className="btn-secondary">Bulk pricing</Link>
                </div>
                <ul className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-[13px]" style={{ color: "var(--fg-muted)" }}>
                  {TRUST.map((t) => (
                    <li key={t} className="inline-flex items-center gap-1.5">
                      <Check size={14} style={{ color: "var(--brand-yellow-deep)" }} /> {t}
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                {loading ? (
                  <div className="skeleton rounded-2xl" style={{ height: 420 }} />
                ) : featured ? (
                  <FeaturedProduct p={featured} />
                ) : (
                  <p style={{ color: "var(--fg-muted)" }}>
                    Nothing listed right now — <Link to="/support" className="underline">email us</Link> for current stock.
                  </p>
                )}
              </div>
            </div>

            {(loading || rest.length > 0) && (
              <>
                <div className="mt-12 mb-3 flex flex-wrap items-center justify-between gap-x-4">
                  <h2 className="text-xl sm:text-2xl font-semibold tracking-tight">More in the shop</h2>
                  <Link to="/guides/how-to-identify-ram" className="min-h-11 inline-flex items-center text-[13px] underline underline-offset-4" style={{ color: "var(--fg-muted)" }}>
                    How to identify your RAM
                  </Link>
                </div>
                {loading ? (
                  <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-5">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="skeleton" style={{ height: 260 }} />
                    ))}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-5">
                    {rest.map((p, i) => (
                      <ProductCard
                        key={p._id || p.slug}
                        p={p}
                        index={i}
                        itemListId="home_inventory"
                        itemListName="Home inventory"
                      />
                    ))}
                    <BulkTile count={rest.length} />
                  </div>
                )}
              </>
            )}

            <StoreReviewsSection data={storeReviews} />
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
