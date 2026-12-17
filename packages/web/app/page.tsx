import { Agents } from '@/components/Agents';
import { Footer } from '@/components/Footer';
import { Hero } from '@/components/Hero';
import { HowItWorks } from '@/components/HowItWorks';
import { Nav } from '@/components/Nav';
import { Plans } from '@/components/Plans';

export default function Home() {
  return (
    <>
      <Nav />
      <main>
        <Hero />
        <HowItWorks />
        <Agents />
        <Plans />
      </main>
      <Footer />
    </>
  );
}
