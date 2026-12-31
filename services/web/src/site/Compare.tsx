import { useState } from "react";
import { type Fact, OTHERS, OURS, PARTS, READ_ON, type Tool } from "./tools";

const TOOLS = [OURS, ...OTHERS];
const SAYS = { yes: "Included", partly: "Partly", extra: "Costs extra", no: "Not there" };
const UNKNOWN = "Nothing found";

function Cell({ fact }: { fact: Fact | undefined }) {
  if (!fact) {
    return (
      <>
        <i data-is="unknown" aria-hidden="true">
          ?
        </i>
        <span className="sr-only">{UNKNOWN}</span>
      </>
    );
  }
  const shown = (
    <>
      <i data-is={fact.is} aria-hidden="true" />
      <span className="sr-only">{SAYS[fact.is]}. </span>
      <span className="says">{fact.words}</span>
    </>
  );
  return fact.link ? <a href={fact.link}>{shown}</a> : <div>{shown}</div>;
}

/** What each tool has. On a phone there is room for two of them, so people choose the second. */
export function Compare() {
  const [beside, setBeside] = useState("Label Studio");
  const side = (tool: Tool) => (tool === OURS ? "ours" : tool.name === beside ? "beside" : "other");
  return (
    <section id="compare" className="wide section">
      <h2>Nothing costs extra</h2>
      <p className="lead">
        OpenAnnotate has one edition, and it costs nothing. What the others have was read on their
        own pages on {READ_ON}, and each mark leads there.
      </p>
      <ul className="signs">
        {Object.entries(SAYS).map(([is, text]) => (
          <li key={is}>
            <i data-is={is} aria-hidden="true" />
            {text}
          </li>
        ))}
        <li>
          <i data-is="unknown" aria-hidden="true">
            ?
          </i>
          {UNKNOWN}
        </li>
      </ul>
      <fieldset className="against">
        <legend className="sr-only">Compare with</legend>
        {OTHERS.map(({ name }) => (
          <label key={name}>
            <input
              type="radio"
              name="against"
              checked={name === beside}
              onChange={() => setBeside(name)}
            />
            {name}
          </label>
        ))}
      </fieldset>
      <table className="matrix">
        <thead>
          <tr>
            <td />
            {TOOLS.map((tool) => (
              <th key={tool.name} scope="col" data-side={side(tool)}>
                {tool.name}
              </th>
            ))}
          </tr>
          <tr className="price">
            <th scope="row">Ten people for a year</th>
            {TOOLS.map((tool) => (
              <td key={tool.name} data-side={side(tool)}>
                <a href={tool.price.link}>
                  <b>{tool.price.text}</b>
                  <span>{tool.price.note}</span>
                </a>
              </td>
            ))}
          </tr>
        </thead>
        {PARTS.map((part) => (
          <tbody key={part.title}>
            <tr className="part">
              <th scope="rowgroup">{part.title}</th>
              {TOOLS.map((tool) => (
                <td key={tool.name} data-side={side(tool)} />
              ))}
            </tr>
            {part.rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">{row.name}</th>
                {TOOLS.map((tool) => (
                  <td key={tool.name} data-side={side(tool)}>
                    <Cell fact={tool.has[row.id]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
      <p className="note">
        Included means that it is in the edition whose price is at the top. Editions and prices
        change, so check before you decide.
      </p>
    </section>
  );
}
