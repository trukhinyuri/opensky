// The composer is an Electron panel. Only the backdrop belongs to AppKit.
// It sits below Chromium, never becomes first responder and dies with the view.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>

static char backdropsKey;

static NSView *newSurface(void) {
    if (@available(macOS 26.0, *)) {
        NSGlassEffectView *glass = [NSGlassEffectView new];
        glass.style = NSGlassEffectViewStyleRegular;
        glass.contentView = [NSView new];
        return glass;
    }
    NSVisualEffectView *blur = [NSVisualEffectView new];
    blur.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    blur.material = NSVisualEffectMaterialPopover;
    blur.state = NSVisualEffectStateActive;
    blur.wantsLayer = YES;
    blur.layer.masksToBounds = YES;
    return blur;
}

bool OSKSetSurface(void *handle, int index, double x, double y,
                   double width, double height, double radius) {
    if (![NSThread isMainThread] || !handle || index < 0 || index > 3) return false;
    @autoreleasepool {
        NSView *root = [(__bridge NSView *)handle window].contentView;
        if (!root) return false;
        NSMutableDictionary *views = objc_getAssociatedObject(root, &backdropsKey);
        NSView *view = views[@(index)];
        if (width <= 0 || height <= 0) {
            view.hidden = YES;
            return true;
        }
        if (!view) {
            if (!views) {
                views = [NSMutableDictionary dictionary];
                objc_setAssociatedObject(root, &backdropsKey, views, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
            }
            view = newSurface();
            [view setAccessibilityElement:NO];
            views[@(index)] = view;
            [root addSubview:view positioned:NSWindowBelow relativeTo:nil];
        }
        [NSAnimationContext beginGrouping];
        [NSAnimationContext currentContext].duration = 0;
        view.frame = NSMakeRect(x, root.isFlipped ? y : NSHeight(root.bounds) - y - height,
                                width, height);
        if (@available(macOS 26.0, *)) {
            ((NSGlassEffectView *)view).cornerRadius = radius;
        } else {
            view.layer.cornerRadius = radius;
        }
        view.hidden = NO;
        [NSAnimationContext endGrouping];
        return true;
    }
}

// The process identifier never leaves the main process. It guards against
// visually identical controls in a different frontmost application.
int OSKFrontmostPID(void) {
    @autoreleasepool {
        return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    }
}
