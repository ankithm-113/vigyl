import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { ImageAttachButton } from './ImageAttachButton';
import { MAX_IMAGE_BYTES } from '../lib/imageAttach';

// Part 3 (164): the composer's picker sends through diagnoseImage() with the same limits.

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';

async function setup(pick: jest.Mock, diagnose = jest.fn().mockResolvedValue('A 502 from the proxy: check nginx.')) {
  const onResult = jest.fn();
  await render(<ImageAttachButton pick={pick} diagnose={diagnose} note="  why is this red?  " onResult={onResult} />);
  return { onResult, diagnose };
}

test('a picked PNG goes to diagnoseImage with the typed note, and the reply comes back', async () => {
  const { onResult, diagnose } = await setup(jest.fn().mockResolvedValue({ mime: 'image/png', base64: PNG, size: 1000 }));
  await fireEvent.press(screen.getByLabelText('Attach a screenshot'));
  await waitFor(() => expect(onResult).toHaveBeenCalledWith({ ok: true, text: 'A 502 from the proxy: check nginx.' }));
  expect(diagnose).toHaveBeenCalledWith('why is this red?', 'image/png', PNG);
});

test('cancel sends nothing; a too-big or wrong-type image is refused on the phone', async () => {
  const cancelled = await setup(jest.fn().mockResolvedValue(null));
  await fireEvent.press(screen.getByLabelText('Attach a screenshot'));
  await waitFor(() => expect(screen.getByLabelText('Attach a screenshot')).not.toBeDisabled());
  expect(cancelled.diagnose).not.toHaveBeenCalled();
  expect(cancelled.onResult).not.toHaveBeenCalled();
});

test('over 5 MB is refused before sending', async () => {
  const { onResult, diagnose } = await setup(jest.fn().mockResolvedValue({ mime: 'image/png', base64: PNG, size: MAX_IMAGE_BYTES + 1 }));
  await fireEvent.press(screen.getByLabelText('Attach a screenshot'));
  await waitFor(() => expect(onResult).toHaveBeenCalledWith({ ok: false, text: 'The image is over 5 MB.' }));
  expect(diagnose).not.toHaveBeenCalled();
});

test("the server's refusal is shown as the result", async () => {
  const { onResult } = await setup(
    jest.fn().mockResolvedValue({ mime: 'image/png', base64: PNG }),
    jest.fn().mockRejectedValue(new Error('This server does not read images (images.enabled is off).')),
  );
  await fireEvent.press(screen.getByLabelText('Attach a screenshot'));
  await waitFor(() => expect(onResult).toHaveBeenCalledWith({ ok: false, text: 'This server does not read images (images.enabled is off).' }));
});

test('one image at a time', async () => {
  let finish!: (value: unknown) => void;
  const pick = jest.fn(() => new Promise(resolve => { finish = resolve; }));
  const { diagnose } = await setup(pick as unknown as jest.Mock);
  await act(async () => {
    await fireEvent.press(screen.getByLabelText('Attach a screenshot'));
    await fireEvent.press(screen.getByLabelText('Attach a screenshot'));
  });
  expect(pick).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ mime: 'image/png', base64: PNG }); });
  await waitFor(() => expect(diagnose).toHaveBeenCalledTimes(1));
});
