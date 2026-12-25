import { content } from '@/lib/content';

const { matrix, addons } = content.plans;

export function Matrix() {
  return (
    <section className="wrap chapter" id="compare">
      <h2>{matrix.heading}</h2>
      <p className="matrix-note">{matrix.note}</p>
      <p className="matrix-note">{matrix.safety}</p>
      <p className="matrix-note">{matrix.fakes}</p>
      <table className="matrix">
        <thead>
          <tr>
            <th scope="col">{matrix.feature}</th>
            {matrix.columns.map(column => <th scope="col" key={column}>{column}</th>)}
          </tr>
        </thead>
        {matrix.groups.map(group => (
          <tbody key={group.title}>
            <tr className="matrix-group"><th scope="rowgroup" colSpan={matrix.columns.length + 1}>{group.title}</th></tr>
            {group.rows.map(row => (
              <tr key={row.name}>
                <th scope="row">{row.name}</th>
                {row.values.length === 1
                  ? <td colSpan={matrix.columns.length} data-label={matrix.allPlans}>{row.values[0]}</td>
                  : row.values.map((value, i) => <td key={matrix.columns[i]} data-label={matrix.columns[i]}>{value}</td>)}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </section>
  );
}

export function Addons() {
  return (
    <section className="wrap chapter" id="add-ons">
      <h2>{addons.heading}</h2>
      <p className="matrix-note">{addons.note}</p>
      <div className="cards">
        {addons.list.map(({ title, body }) => (
          <article key={title}>
            <small>{addons.status}</small>
            <h3>{title}</h3>
            <p>{body}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
