import { Cards, Intro, Rows } from '@/components/Sections';
import { NetlifyForm } from '@/components/Signup';
import { content } from '@/lib/content';

const { intro, pricing, features, runtime, contact } = content.enterprise;
export const metadata = { title: intro.label + ' — ' + content.nav.logo, description: intro.description };

export default function Page() {
  return (
    <main>
      <div className="wrap">
        <div className="enterprise-lead">
          <Intro {...intro} />
          <section className="enterprise-price">
            <small>{pricing.seats}</small>
            <h2>{pricing.price}<span>{pricing.period}</span></h2>
            <p>{pricing.annualPrice}</p>
            <p>{pricing.saving}</p>
            <div className="mt-8 flex flex-wrap items-center gap-5">
              <a className="button" href={pricing.action.href}>{pricing.action.label}</a>
              <a href="#contact">{contact.title}</a>
            </div>
          </section>
        </div>
        <Cards items={features} />
        <div className="chapter">
          <Rows items={[runtime]} />
          <section id="contact" className="row enterprise-contact">
            <h2>{contact.title}</h2>
            <NetlifyForm name="enterprise">
              <label>{contact.name}<input name="name" autoComplete="name" required /></label>
              <label>{contact.email}<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>
              <label>{contact.company}<input name="company" autoComplete="organization" required /></label>
              <label>{contact.size}
                <select name="team-size" required defaultValue="">
                  <option value="" disabled>{contact.choose}</option>
                  {contact.sizes.map(size => <option key={size}>{size}</option>)}
                </select>
              </label>
              <label className="col-span-full">{contact.message}<textarea name="message" rows={5} maxLength={2000} /></label>
            </NetlifyForm>
          </section>
        </div>
      </div>
    </main>
  );
}
