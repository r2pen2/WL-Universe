import { WLCardCarousel } from "../../../../packages/web-legos/components/CardCarousel.jsx";

/**
 * WLCardCarousel: the standard carousel on every WL site. Swipe on a phone; drag, scroll or use the
 * arrows on desktop; arrow keys once focused. Click a side card to bring it to the center.
 */
export default {
  title: "UI elements/Card carousel",
  parameters: { layout: "fullscreen" },
  argTypes: {
    loop: { control: "boolean" },
    arrows: { control: "boolean" },
    rotate: { control: { type: "range", min: 0, max: 45, step: 1 } },
    depth: { control: { type: "range", min: 0, max: 400, step: 10 } },
    cardBackground: { control: "color" },
  },
  args: { loop: true, arrows: true, rotate: 15, depth: 200 },
};

const hues = [265, 200, 150, 30, 340, 95, 220];

const people = [
  { name: "Maya R.", role: "Parent, Grade 3", quote: "My daughter actually asks to go to class now. Thank you for making it fun." },
  { name: "Daniel K.", role: "Garden client", quote: "The beds look incredible and she taught me how to keep them that way." },
  { name: "Priya S.", role: "Workshop guest", quote: "Thoughtful, warm, and practical. I left with a plan I'm still using." },
  { name: "Tom W.", role: "Parent, Grade 5", quote: "Small classes, real attention. You can tell the teachers care." },
  { name: "Lena M.", role: "Coaching client", quote: "Every session moved me forward. I wish I'd started sooner." },
];

function PhotoSlide({ index }) {
  const hue = hues[index % hues.length];
  return (
    <div
      style={{
        aspectRatio: "4 / 5",
        background: `linear-gradient(160deg, hsl(${hue} 55% 62%), hsl(${hue + 40} 50% 38%))`,
        display: "flex",
        alignItems: "flex-end",
        padding: 16,
        color: "white",
        font: "600 18px system-ui, sans-serif",
      }}
    >
      Photo {index + 1}
    </div>
  );
}

function TestimonialSlide({ person, index }) {
  const hue = hues[index % hues.length];
  return (
    <div style={{ display: "flex", flexDirection: "column", font: "16px system-ui, sans-serif" }}>
      <div
        style={{
          aspectRatio: "1 / 1",
          background: `linear-gradient(160deg, hsl(${hue} 20% 70%), hsl(${hue} 15% 40%))`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "white",
          fontSize: 64,
          fontWeight: 600,
        }}
      >
        {person.name[0]}
      </div>
      <div style={{ padding: 20, display: "flex", flexDirection: "column", gap: 10, flex: 1 }}>
        <span style={{ lineHeight: 1.45 }}>&ldquo;{person.quote}&rdquo;</span>
        <span style={{ marginTop: "auto", fontWeight: 600 }}>{person.name}</span>
        <span style={{ color: "#666", fontSize: 14 }}>{person.role}</span>
      </div>
    </div>
  );
}

/** Image slides at their natural shape. */
export const Photos = {
  render: (args) => (
    <div style={{ padding: "24px 0", background: "#f5f5f5" }}>
      <WLCardCarousel {...args} ariaLabel="Photos" items={hues.map((_, i) => <PhotoSlide index={i} key={i} />)} />
    </div>
  ),
};

/** Testimonials with a large photo on top. */
export const Testimonials = {
  render: (args) => (
    <div style={{ padding: "24px 0", background: "#1d3557" }}>
      <WLCardCarousel {...args} ariaLabel="Testimonials" items={people.map((p, i) => <TestimonialSlide person={p} index={i} key={i} />)} />
    </div>
  ),
};

/** `cardAspect="5 / 7"`: every card shaped like a playing card. */
export const PlayingCardShape = {
  args: { cardAspect: "5 / 7" },
  render: (args) => (
    <div style={{ padding: "24px 0", background: "#f5f5f5" }}>
      <WLCardCarousel {...args} ariaLabel="Testimonials" items={people.map((p, i) => <TestimonialSlide person={p} index={i} key={i} />)} />
    </div>
  ),
};

/** `loop={false}`: stops at the first and last card. */
export const NoLoop = {
  args: { loop: false },
  render: Photos.render,
};
