import { bootstrapApplication } from '@angular/platform-browser';
import { AppComponent } from './app/app.component';
import { appConfig } from './app/app.config';
import { environment as productionEnvironment } from './environments/environment.prod';
import './polyfills';

jest.mock('@angular/platform-browser', () => ({
  ...jest.requireActual('@angular/platform-browser'),
  bootstrapApplication: jest.fn()
}));

it('bootstraps the app and reports bootstrap failures', async () => {
  const error = new Error('bootstrap failed');
  (bootstrapApplication as jest.Mock).mockRejectedValue(error);
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  await import('./main');
  await Promise.resolve();
  expect(bootstrapApplication).toHaveBeenCalledWith(AppComponent, appConfig);
  expect(log).toHaveBeenCalledWith(error);
  log.mockRestore();
});

it('enables production mode in the production environment', () => {
  expect(productionEnvironment.production).toBe(true);
});
