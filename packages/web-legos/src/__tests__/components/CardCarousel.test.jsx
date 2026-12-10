import { WLCardCarousel } from "../../../components/Content"
import { fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom"

describe("WLCardCarousel", () => {

  const slides = ["One", "Two", "Three"].map((label) => <div key={label}>{label}</div>);

  test("renders each slide once for screen readers, with clones hidden when looping", () => {
    render(<WLCardCarousel ariaLabel="Test carousel" items={slides} />);
    expect(screen.getByRole("region", { name: "Test carousel" })).toBeInTheDocument();
    // Three copies of three slides; only the middle copy is exposed to assistive tech.
    expect(screen.getAllByText("Two")).toHaveLength(3);
    const slidesShown = screen.getAllByText("Two").filter((el) => !el.closest("[aria-hidden='true']"));
    expect(slidesShown).toHaveLength(1);
    expect(slidesShown[0].closest("[aria-roledescription='slide']")).toHaveAttribute("aria-label", "2 of 3");
  });

  test("renders a single copy without looping", () => {
    render(<WLCardCarousel loop={false} items={slides} />);
    expect(screen.getAllByText("Two")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  test("covers off-center cards so a click centers them instead of activating them", () => {
    const onClick = jest.fn();
    render(<WLCardCarousel loop={false} items={[<button key="a">A</button>, <button key="b" onClick={onClick}>B</button>]} />);
    // The first card starts centered; the second is covered.
    expect(screen.getAllByTestId("wl-card-carousel-shield")).toHaveLength(1);
    fireEvent.click(screen.getAllByTestId("wl-card-carousel-shield")[0]);
    expect(onClick).not.toHaveBeenCalled();
  });

  test("accepts slides as children, and renders nothing when empty", () => {
    const { rerender } = render(<WLCardCarousel><div>Child</div></WLCardCarousel>);
    expect(screen.getByText("Child")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();
    rerender(<WLCardCarousel items={[]} />);
    expect(screen.queryByTestId("wl-card-carousel")).not.toBeInTheDocument();
  });
});
