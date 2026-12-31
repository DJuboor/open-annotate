import { expect, it } from "vitest";
import { formulaIn, takeFormulas } from "./formulas";

const found = (text: string) => takeFormulas(text).formulas.map((f) => f.tex);

it("finds formulas in every way models write them", () => {
  expect(found("so $a_1*b_2$ is \\(x_1\\), the $n$th")).toEqual(["a_1*b_2", "x_1", "n"]);
  expect(found("with $ n $ as $ \\frac{1}{2} $: done ($r$)")).toEqual(["n", "\\frac{1}{2}", "r"]);
  const { text, formulas } = takeFormulas(
    "$$\nx^2\n$$ and \\[y \\\\[2pt] z\\]\n\\begin{align*}a&=b\\end{align*}",
  );
  expect(formulas).toMatchObject([
    { tex: "x^2", display: true },
    { tex: "y \\\\[2pt] z", display: true },
    { tex: "\\begin{align*}a&=b\\end{align*}", display: true },
  ]);
  const codes = [...text.matchAll(/`([^`]+)`/g)].map((m) => formulaIn(m[1], formulas));
  expect(codes).toEqual(formulas);
});

it("leaves prices, escaped signs and code alone", () => {
  for (const text of [
    "$5 and $10",
    "5 $ and 10 $ more",
    "$ 5 for you and $ 6 for me",
    "from $5 to $6_000",
    "$20 for shipping, 3 US$",
    "US$5 and HK$7",
    "\\$5 or 6\\$",
    "$HOME/bin:$PATH",
    "`$a_1$` and\n```\n$b_2$\n```",
  ])
    expect(takeFormulas(text)).toEqual({ text, formulas: [] });
  expect(found("$2 \\text{ apples}$ cost $3x$ dollars")).toEqual(["2 \\text{ apples}", "3x"]);
});
