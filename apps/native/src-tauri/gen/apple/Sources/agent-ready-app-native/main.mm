#include "bindings/bindings.h"

#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

namespace {

using WillConnectImp = void (*)(id, SEL, UIScene *, UISceneSession *, UISceneConnectionOptions *);
WillConnectImp g_original_will_connect = nullptr;

// Workaround for tao 0.37 on iOS 26+ UIScene lifecycle: `TaoSceneDelegate`'s
// `scene:willConnectToSession:options:` forwards to `connect_scene`, which ignores
// `connectionOptions.URLContexts`. Without forwarding those launch URLs to
// `scene:openURLContexts:`, cold-start deep links (such as OAuth callbacks or
// `<scheme>://licenses`) are silently dropped on iOS 26+.
void forwarded_will_connect(
	id self,
	SEL _cmd,
	UIScene *scene,
	UISceneSession *session,
	UISceneConnectionOptions *connection_options
) {
	if (g_original_will_connect != nullptr) {
		g_original_will_connect(self, _cmd, scene, session, connection_options);
	}

	NSSet<UIOpenURLContext *> *url_contexts = connection_options.URLContexts;
	if (url_contexts.count == 0) {
		return;
	}

	SEL open_sel = @selector(scene:openURLContexts:);
	if (![self respondsToSelector:open_sel]) {
		return;
	}

	dispatch_async(dispatch_get_main_queue(), ^{
		[(id<UISceneDelegate>)self scene:scene openURLContexts:url_contexts];
	});
}

void install_cold_start_deep_link_forwarding() {
	__block id observer = nil;
	observer = [[NSNotificationCenter defaultCenter]
		addObserverForName:UIApplicationDidFinishLaunchingNotification
					object:nil
					 queue:nil
				usingBlock:^(__unused NSNotification *note) {
					if (observer != nil) {
						[[NSNotificationCenter defaultCenter] removeObserver:observer];
						observer = nil;
					}

					Class scene_delegate_cls = NSClassFromString(@"TaoSceneDelegate");
					if (scene_delegate_cls == Nil) {
						return;
					}

					SEL will_connect_sel = @selector(scene:willConnectToSession:options:);
					Method method = class_getInstanceMethod(scene_delegate_cls, will_connect_sel);
					if (method == nullptr) {
						return;
					}

					g_original_will_connect =
						reinterpret_cast<WillConnectImp>(method_getImplementation(method));
					method_setImplementation(
						method,
						reinterpret_cast<IMP>(forwarded_will_connect)
					);
				}];
}

} // namespace

int main(int argc, char * argv[]) {
	@autoreleasepool {
		install_cold_start_deep_link_forwarding();
	}
	ffi::start_app();
	return 0;
}
