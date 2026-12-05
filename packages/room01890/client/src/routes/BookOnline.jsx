import { Navigate } from "react-router-dom";
import { isBookable, visitorPicksLength } from "../libraries/Web-Legos/api/booking.js";
import { useOfferings } from "../components/storefront/storefront.js";

/** The consultation offering: one named "Consultation", else the first fixed-length one. */
export function consultationOffering(offerings) {
  const active = (offerings || []).filter(isBookable);
  return active.find((o) => /consult/i.test(o.name || "")) || active.find((o) => !visitorPicksLength(o)) || null;
}

/**
 * /book-online (WL-39, R5.1): the old Wix "Book Online" page. It now sends visitors to /book with the
 * consultation picked, so links to it keep working.
 */
export default function BookOnline() {
  const { offerings, loaded } = useOfferings();
  if (!loaded) {
    return (
      <section className="r01-evpage">
        <div className="r01-store__checking" role="status">
          Loading…
        </div>
      </section>
    );
  }
  const consultation = consultationOffering(offerings);
  return <Navigate to={consultation ? `/book?offering=${encodeURIComponent(consultation.id)}` : "/book"} replace />;
}
