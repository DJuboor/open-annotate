/** What models find before people begin, as docs/models.md and services/ml/README.md measured it. */
import { FILE } from "./links";

const FOUND = [
  {
    what: "Heartbeats in ECGs",
    on: "109,494 beats in MIT-BIH Arrhythmia",
    score: "99.9%",
    measure: "found",
  },
  {
    what: "Calls of birds",
    on: "1,919 calls in an hour of a forest",
    score: "90%",
    measure: "found",
  },
  {
    what: "Words, with their times",
    on: "Two doctor’s calls of PriMock57, with every “uh”",
    score: "89%",
    measure: "of words right",
  },
  {
    what: "Tables, with rows, columns and merged cells",
    on: "200 tables in medical and scientific articles",
    score: "75%",
    measure: "fully right",
  },
  {
    what: "Drugs and diseases in texts",
    on: "500 medical abstracts of BC5CDR",
    score: "71%",
    measure: "found",
  },
  {
    what: "Things by a sentence, “the cup on the left”",
    on: "265 sentences about photos, 67 about something that is not there",
    score: "66%",
    measure: "fully right",
  },
];

export function FirstLabels() {
  return (
    <section id="first-labels" className="section wide trips">
      <div>
        <h2>Models label first, on your machines</h2>
        <p className="lead">One command starts most of them. One key keeps what they found.</p>
        <p className="note">
          Also organs in CT and MR, outlines from a click, and objects by name.{" "}
          <a href={`${FILE}/docs/models.md#which-model-for-what`}>
            Every model, and where it is weak
          </a>
        </p>
      </div>
      <ul>
        {FOUND.map(({ what, on, score, measure }) => (
          <li key={what}>
            <h3>{what}</h3>
            <p>{on}</p>
            <p className="score">
              <b>{score}</b> {measure}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
