import { FILE } from "./links";
import trips from "./round-trips.json";

export function RoundTrips() {
  return (
    <section id="round-trips" className="section wide trips">
      <div>
        <h2>What goes in comes out the same</h2>
        <p className="lead">
          We imported the labels of public benchmarks, exported them again, and scored the result
          against the original.
        </p>
        <p className="note">
          Little slips count. When boxes around words are 0.7 points too wide, a perfect page of
          DocLayNet falls to 0.82, which is where people end up who label it twice.{" "}
          <a href={`${FILE}/bench/README.md#round-trips`}>
            How to run this yourself, and what does not survive
          </a>
        </p>
      </div>
      <ul>
        {trips.map(({ set, what, format, score, measure }) => (
          <li key={set}>
            <h3>{set}</h3>
            <p>
              {what}, as {format}
            </p>
            <p className="score">
              <b>{score}</b> {measure}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
