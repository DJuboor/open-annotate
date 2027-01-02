import { FILE } from "./links";
import trips from "./round-trips.json";

export function RoundTrips() {
  return (
    <section id="round-trips" className="section wide trips">
      <div>
        <h2>What goes in comes out the same</h2>
        <p className="lead">
          Labels of public benchmarks, imported, exported, and scored against the original.
        </p>
        <p className="note">
          Little slips count: boxes 0.7 points too wide take a perfect page of DocLayNet to 0.82.{" "}
          <a href={`${FILE}/bench/README.md#round-trips`}>Run it, and see what does not survive</a>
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
