#pragma once

#include <SDL.h>
#include <stdexcept>

namespace pmjs::test {
class RendererContext {
 public:
  RendererContext(const char* title, int width, int height) {
    SDL_SetHint(SDL_HINT_VIDEO_X11_FORCE_EGL, "1");
    if (SDL_Init(SDL_INIT_VIDEO) != 0) throw std::runtime_error(SDL_GetError());
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK, SDL_GL_CONTEXT_PROFILE_ES);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION, 3);
    window = SDL_CreateWindow(title, 0, 0, width, height, SDL_WINDOW_OPENGL | SDL_WINDOW_HIDDEN);
    if (window) context = SDL_GL_CreateContext(window);
    if (!context) {
      std::runtime_error error(SDL_GetError());
      if (window) SDL_DestroyWindow(window);
      SDL_Quit();
      throw error;
    }
  }

  RendererContext(const RendererContext&) = delete;
  RendererContext& operator=(const RendererContext&) = delete;

  ~RendererContext() {
    SDL_GL_DeleteContext(context);
    SDL_DestroyWindow(window);
    SDL_Quit();
  }

 private:
  SDL_Window* window = nullptr;
  SDL_GLContext context = nullptr;
};
}  // namespace pmjs::test
